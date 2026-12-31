import {
  formatSearchQuery,
  type HighlightSegment,
  highlightSegments,
  parseSearchQuery,
  searchMaxQueryLength,
  searchTextParts,
} from "@zeke/shared/searchQuery";
import { isConversation, otherOfOneToOne, placeName } from "./conversations.ts";
import type { DocKind } from "@zeke/shared";
import { docTitleOf } from "./docsSidebar.ts";
import { type SettingsSection, settingsSectionOf } from "./settingsSections.ts";
import type { ChannelEntry } from "./useChannels.ts";

/**
 * The quick switcher's lists, as pure functions of what the window has
 * already loaded: the workspace's channels and conversations, its people,
 * the unread counts and what `quickSwitcherRecents.ts` remembers. Nothing
 * here asks the network: typing narrows at once. Searching messages and
 * files is the one step that does, handed on by the switcher.
 */

/**
 * A person the viewer may start a conversation with, from the server's
 * conversation candidates list (`candidatesOf`). Never built from the
 * raw member list, so guests only see people they share a channel with.
 */
export interface SwitcherPerson {
  readonly userId: string;
  readonly name: string;
}

/** What the lists are made from. */
export interface SwitcherSource {
  /** The person looking, through this account. */
  readonly viewerId: string;
  /** The workspace's known channels and conversations (`knownChannelsOf`, already deduplicated). */
  readonly channels: ReadonlyArray<ChannelEntry>;
  /** People the viewer may start a DM with (`candidatesOf(channels, entry)?.people`). */
  readonly people: ReadonlyArray<SwitcherPerson>;
  /** Newest first (`QuickSwitcherRecents.channelIds`). */
  readonly recentChannelIds: ReadonlyArray<string>;
  /** Newest first (`QuickSwitcherRecents.searches`). */
  readonly recentSearches: ReadonlyArray<string>;
  /** The channel on screen, left out of Recent: it is where the person already is. */
  readonly currentChannelId: string | null;
  /** The count a row's pill shows (0 for none): `badgeCountOf` from `sidebarSections.ts`. */
  readonly badgeOf: (channel: ChannelEntry) => number;
  /** The workspace's docs as the docs list has them, a Space's among them. */
  readonly docs: ReadonlyArray<SwitcherDoc>;
  /** Newest first (`QuickSwitcherRecents.docIds`). */
  readonly recentDocIds: ReadonlyArray<string>;
  /** The doc open in Docs, left out of Recent docs. */
  readonly currentDocId: string | null;
  /** The pages of Settings there are for the viewer (`listedSettingsSections`). */
  readonly settingsSections: ReadonlyArray<SettingsSection>;
}

/** A doc the switcher can open: its kind gives its mark, its Space names where it lives. */
export interface SwitcherDoc {
  readonly id: string;
  readonly title: string;
  readonly kind: DocKind;
  /** The name of the Space it is in, or `null` outside one. */
  readonly spaceName: string | null;
}

/** A channel or conversation to open. `name` is what the row shows and matches. */
export interface SwitcherChannelItem {
  readonly kind: "channel";
  readonly key: string;
  readonly channel: ChannelEntry;
  readonly name: string;
  readonly badge: number;
}

/** Someone without a one-to-one yet: choosing them starts it. */
export interface SwitcherPersonItem {
  readonly kind: "person";
  readonly key: string;
  readonly userId: string;
  readonly name: string;
}

/** A search run lately, to run again. */
export interface SwitcherRecentSearchItem {
  readonly kind: "recent-search";
  readonly key: string;
  readonly query: string;
}

/** A doc to open in Docs. `name` is its title as people read it. */
export interface SwitcherDocItem {
  readonly kind: "doc";
  readonly key: string;
  readonly docId: string;
  readonly name: string;
  readonly docKind: DocKind;
  readonly spaceName: string | null;
}

/** A page of Settings to open. `name` is its label there. */
export interface SwitcherSettingsItem {
  readonly kind: "settings";
  readonly key: string;
  readonly section: SettingsSection;
  readonly name: string;
}

export type SwitcherItem =
  | SwitcherChannelItem
  | SwitcherPersonItem
  | SwitcherRecentSearchItem
  | SwitcherDocItem
  | SwitcherSettingsItem;

export type SwitcherSectionId =
  | "recent"
  | "workspace"
  | "recent-docs"
  | "recent-searches"
  | "channels"
  | "dms"
  | "people"
  | "docs"
  | "settings";

export interface SwitcherSection {
  readonly id: SwitcherSectionId;
  readonly title: string;
  readonly items: ReadonlyArray<SwitcherItem>;
}

/** How many rows a section lists. */
export const recentRowsLimit = 8;
export const matchRowsLimit = 6;

/** Where a typed `#` or `@` narrows the lists to. */
type Scope = "all" | "channels" | "people";

/** What the person typed, read for the lists: its scope, and the text to match in lowercase. */
export interface SwitcherNeedle {
  readonly scope: Scope;
  readonly text: string;
}

/** An operator of workspace search (`in:`, `from:`, `has:`): a search, never a name. */
const operatorToken = /(?:^|\s)(?:in|from|has):/iu;

/**
 * The needle of `query`, or `null` while there is nothing to match (an
 * empty box) and for a query of search operators, which only searching
 * messages answers. A leading `#` keeps to channels, a leading `@` to
 * direct messages and people; the rest is matched.
 */
export function switcherNeedle(query: string): SwitcherNeedle | null {
  const trimmed = query.trim();
  if (trimmed === "" || operatorToken.test(trimmed)) {
    return null;
  }
  const sigil = trimmed[0];
  if (sigil === "#" || sigil === "@") {
    return {
      scope: sigil === "#" ? "channels" : "people",
      text: trimmed.slice(1).trim().toLowerCase(),
    };
  }
  return { scope: "all", text: trimmed.toLowerCase() };
}

const isWordCharacter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{M}\p{N}]/u.test(character);

/**
 * How well `name` matches `needle` (lowercase): 4 the whole name, 3 its
 * start, 2 a word's start inside it, 1 anywhere, 0 not at all. An empty
 * needle (a lone `#` or `@`) matches everything a little.
 */
export function matchRank(name: string, needle: string): number {
  if (needle === "") {
    return 1;
  }
  const lower = name.toLowerCase();
  if (lower === needle) {
    return 4;
  }
  if (lower.startsWith(needle)) {
    return 3;
  }
  let from = lower.indexOf(needle);
  if (from === -1) {
    return 0;
  }
  while (from !== -1) {
    if (!isWordCharacter(lower[from - 1])) {
      return 2;
    }
    from = lower.indexOf(needle, from + 1);
  }
  return 1;
}

/** What a channel row is called: a channel's own name (its `#` is the icon), a conversation's title. */
export const rowNameOf = (channel: ChannelEntry, viewerId: string) =>
  isConversation(channel) ? placeName(channel, viewerId) : channel.name;

const channelItem = (
  source: SwitcherSource,
  channel: ChannelEntry,
  name: string = rowNameOf(channel, source.viewerId),
): SwitcherChannelItem => ({
  kind: "channel",
  key: channel.id,
  channel,
  name,
  badge: source.badgeOf(channel),
});

const docItem = (doc: SwitcherDoc): SwitcherDocItem => ({
  kind: "doc",
  key: `doc:${doc.id}`,
  docId: doc.id,
  name: docTitleOf(doc.title),
  docKind: doc.kind,
  spaceName: doc.spaceName,
});

/**
 * The sections while the box is empty: Recent (or the workspace's list),
 * Recent docs, then Recent searches.
 */
function emptySections(source: SwitcherSource): Array<SwitcherSection> {
  const byId = new Map(source.channels.map((channel) => [channel.id, channel]));
  const recent = source.recentChannelIds
    .filter((id) => id !== source.currentChannelId)
    .flatMap((id) => {
      const channel = byId.get(id);
      return channel === undefined ? [] : [channelItem(source, channel)];
    })
    .slice(0, recentRowsLimit);
  const sections: Array<SwitcherSection> =
    recent.length > 0
      ? [{ id: "recent", title: "Recent", items: recent }]
      : [
          {
            id: "workspace",
            title: "Channels and direct messages",
            items: source.channels
              .filter((channel) => channel.id !== source.currentChannelId)
              .slice(0, recentRowsLimit)
              .map((channel) => channelItem(source, channel)),
          },
        ];
  const docsById = new Map(source.docs.map((doc) => [doc.id, doc]));
  const recentDocs = source.recentDocIds
    .filter((id) => id !== source.currentDocId)
    .flatMap((id) => {
      const doc = docsById.get(id);
      return doc === undefined ? [] : [docItem(doc)];
    })
    .slice(0, recentRowsLimit);
  if (recentDocs.length > 0) {
    sections.push({ id: "recent-docs", title: "Recent docs", items: recentDocs });
  }
  if (source.recentSearches.length > 0) {
    sections.push({
      id: "recent-searches",
      title: "Recent searches",
      items: source.recentSearches.map((query) => ({
        kind: "recent-search",
        key: `search:${query}`,
        query,
      })),
    });
  }
  return sections.filter((section) => section.items.length > 0);
}

/** How much has to be typed before a word a settings row does not show finds it. */
const hiddenWordsFrom = 3;

/**
 * The pages of Settings `needle` finds, best match first: by a word of
 * the label from its start, or by "settings" and the page's
 * `searchWords`. All of them, so "settings" lists every page there is.
 */
function settingsMatches(
  sections: ReadonlyArray<SettingsSection>,
  needle: string,
): Array<SwitcherSettingsItem> {
  return sections
    .flatMap((section) => {
      const { label, searchWords = "" } = settingsSectionOf(section);
      const byLabel = matchRank(label, needle);
      const byWords =
        needle.length >= hiddenWordsFrom &&
        matchRank(`${label} settings ${searchWords}`, needle) >= 2;
      return byLabel >= 2 || byWords
        ? [
            {
              rank: byLabel,
              item: { kind: "settings", key: `settings:${section}`, section, name: label } as const,
            },
          ]
        : [];
    })
    .toSorted((a, b) => b.rank - a.rank)
    .map(({ item }) => item);
}

interface Ranked<T> {
  readonly item: T;
  readonly rank: number;
  readonly recency: number;
  readonly badge: number;
  readonly name: string;
}

/** Best match first; then the more recent, then the unread, then by name. */
const byRank = <T>(a: Ranked<T>, b: Ranked<T>) =>
  b.rank - a.rank ||
  a.recency - b.recency ||
  Number(b.badge > 0) - Number(a.badge > 0) ||
  a.name.localeCompare(b.name);

/** The sections for a typed needle: Channels, Direct messages, People, Docs, Settings, each best match first. */
function matchSections(source: SwitcherSource, needle: SwitcherNeedle): Array<SwitcherSection> {
  const recency = new Map(source.recentChannelIds.map((id, index) => [id, index]));
  const channelRows: Array<Ranked<SwitcherChannelItem>> = [];
  const conversationRows: Array<Ranked<SwitcherChannelItem>> = [];
  // Someone with a one-to-one already is found through it, never twice.
  const withOneToOne = new Set<string>();
  for (const channel of source.channels) {
    const conversation = isConversation(channel);
    if (conversation) {
      const other = otherOfOneToOne(channel, source.viewerId);
      if (other !== undefined) {
        withOneToOne.add(other.userId);
      }
    }
    if (needle.scope === (conversation ? "channels" : "people")) {
      continue;
    }
    const name = rowNameOf(channel, source.viewerId);
    const rank = matchRank(name, needle.text);
    if (rank > 0) {
      const item = channelItem(source, channel, name);
      (conversation ? conversationRows : channelRows).push({
        item,
        rank,
        recency: recency.get(channel.id) ?? Number.POSITIVE_INFINITY,
        badge: item.badge,
        name: item.name,
      });
    }
  }
  const peopleRows: Array<Ranked<SwitcherPersonItem>> =
    needle.scope === "channels"
      ? []
      : source.people.flatMap((person) => {
          if (person.userId === source.viewerId || withOneToOne.has(person.userId)) {
            return [];
          }
          const rank = matchRank(person.name, needle.text);
          return rank === 0
            ? []
            : [
                {
                  item: {
                    kind: "person",
                    key: `person:${person.userId}`,
                    userId: person.userId,
                    name: person.name,
                  } satisfies SwitcherPersonItem,
                  rank,
                  recency: Number.POSITIVE_INFINITY,
                  badge: 0,
                  name: person.name,
                },
              ];
        });
  const top = <T>(rows: Array<Ranked<T>>) =>
    rows
      .toSorted(byRank)
      .slice(0, matchRowsLimit)
      .map((row) => row.item);
  const docRecency = new Map(source.recentDocIds.map((id, index) => [id, index]));
  const docRows: Array<Ranked<SwitcherDocItem>> =
    needle.scope !== "all"
      ? []
      : source.docs.flatMap((doc) => {
          const item = docItem(doc);
          const rank = matchRank(item.name, needle.text);
          return rank === 0
            ? []
            : [
                {
                  item,
                  rank,
                  recency: docRecency.get(doc.id) ?? Number.POSITIVE_INFINITY,
                  badge: 0,
                  name: item.name,
                },
              ];
        });
  const sections: Array<SwitcherSection> = [
    { id: "channels", title: "Channels", items: top(channelRows) },
    { id: "dms", title: "Direct messages", items: top(conversationRows) },
    { id: "people", title: "People", items: top(peopleRows) },
    { id: "docs", title: "Docs", items: top(docRows) },
    {
      id: "settings",
      title: "Settings",
      items: needle.scope === "all" ? settingsMatches(source.settingsSections, needle.text) : [],
    },
  ];
  return sections.filter((section) => section.items.length > 0);
}

/**
 * The switcher's sections for `query`: Recent and Recent searches while
 * it is empty; the matching channels, direct messages, people, docs and
 * pages of Settings while something is typed; none for a query of search operators.
 */
export function switcherSections(
  source: SwitcherSource,
  query: string,
): ReadonlyArray<SwitcherSection> {
  if (query.trim() === "") {
    return emptySections(source);
  }
  const needle = switcherNeedle(query);
  return needle === null ? [] : matchSections(source, needle);
}

/**
 * `text` in pieces for the row to draw, the part `needle` matched marked:
 * by word starts as search highlights them (`highlightSegments`), else
 * the first place it appears. Plain text, never HTML.
 */
export function matchSegments(text: string, needle: string): ReadonlyArray<HighlightSegment> {
  if (needle === "") {
    return text === "" ? [] : [{ text, matched: false }];
  }
  const segments = highlightSegments(text, searchTextParts(needle));
  if (segments.some((segment) => segment.matched)) {
    return segments;
  }
  const at = text.toLowerCase().indexOf(needle);
  if (at === -1) {
    return segments;
  }
  return [
    { text: text.slice(0, at), matched: false },
    { text: text.slice(at, at + needle.length), matched: true },
    { text: text.slice(at + needle.length), matched: false },
  ].filter((segment) => segment.text !== "");
}

/** The operator hints under the box, and what each puts in it. */
export const operatorHints = [
  { label: "in:#channel", insert: "in:#" },
  { label: "from:@person", insert: "from:@" },
  { label: "has:file", insert: "has:file" },
  { label: "has:link", insert: "has:link" },
] as const;

export type OperatorInsert = (typeof operatorHints)[number]["insert"];

/** A trailing `in:`/`from:` still waiting for its value. */
const waitingOperator = (key: "in" | "from") =>
  new RegExp(`(?:^|\\s)${key}:${key === "in" ? "#" : "@"}?$`, "iu");

/**
 * The box's text after a hint is chosen: the operator at the end, one
 * space before it. A `has:` already there stays as it is; an `in:` or
 * `from:` takes the place of the one there, and one already waiting for
 * its value is left alone. `has:` ends with a space, ready for words;
 * `in:#` and `from:@` wait for their name.
 */
export function withOperator(query: string, insert: OperatorInsert): string {
  const parsed = parseSearchQuery(query);
  if ((insert === "has:file" && parsed.hasFile) || (insert === "has:link" && parsed.hasLink)) {
    return query;
  }
  if (insert === "has:file" || insert === "has:link") {
    const before = query.trimEnd();
    return `${before === "" ? "" : `${before} `}${insert} `;
  }
  const key = insert === "in:#" ? "in" : "from";
  if (waitingOperator(key).test(query.trimEnd())) {
    return query;
  }
  const existing = key === "in" ? parsed.inChannel : parsed.fromPerson;
  const before = (
    existing === null
      ? query
      : formatSearchQuery(
          key === "in" ? { ...parsed, inChannel: null } : { ...parsed, fromPerson: null },
        )
  ).trimEnd();
  return `${before === "" ? "" : `${before} `}${insert}`;
}

/** Whether `query` can be searched across the workspace: non-blank and within the server's cap. */
export const canSearchWorkspace = (query: string) => {
  const trimmed = query.trim();
  return trimmed !== "" && trimmed.length <= searchMaxQueryLength;
};

/** What the switcher's Browse channels action says, and what typing matches. */
export const browseChannelsLabel = "Browse channels";

/**
 * Whether the switcher offers Browse channels for `query`, to whoever may
 * browse: with nothing typed, after a lone `#`, and while what is typed
 * matches its words ("browse", "chan"). Never for `@` (people) or a query
 * of search operators.
 */
export function offersBrowseChannels(query: string): boolean {
  if (query.trim() === "") {
    return true;
  }
  const needle = switcherNeedle(query);
  if (needle === null || needle.scope === "people") {
    return false;
  }
  return needle.text === ""
    ? needle.scope === "channels"
    : matchRank(browseChannelsLabel, needle.text) > 0;
}
