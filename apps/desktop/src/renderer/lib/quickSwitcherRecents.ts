import type { AccountsViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { searchMaxQueryLength } from "@zeke/shared/searchQuery";
import { useEffect } from "react";
import { usableAccounts } from "./useAccounts.ts";

/**
 * What the quick switcher remembers per account and workspace: the
 * channels and direct messages opened lately, the docs opened lately (a
 * Space's among them), and the searches run lately. Kept in the window's own `localStorage`, like
 * `sidebarPreferences.ts`: nothing the server or another computer needs.
 * Storage that is blocked, full or holds something else only means an
 * empty list, never an error.
 *
 * The title bar's Recents menu is `navigationHistory.ts`'s, for this run
 * only; these outlive a restart, so the switcher has something to offer
 * on the first ⌘T.
 */
export interface QuickSwitcherRecents {
  /** Channel and conversation ids, newest first, each once. */
  readonly channelIds: ReadonlyArray<string>;
  /** Searches as typed (trimmed), newest first, each once. */
  readonly searches: ReadonlyArray<string>;
  /** Doc ids, newest first, each once. */
  readonly docIds: ReadonlyArray<string>;
}

/** How many channels and searches are kept. */
export const recentChannelsLimit = 12;
export const recentSearchesLimit = 8;
export const recentDocsLimit = 8;

/** Prefix shared by every workspace's stored quick-switcher recents. */
const storagePrefix = "zeke.quickSwitcher.";

export const noRecents: QuickSwitcherRecents = { channelIds: [], searches: [], docIds: [] };

const storageKey = (accountId: string, workspaceId: string) =>
  `${storagePrefix}${accountId}.${workspaceId}`;

/** In-session fallback when `localStorage` refuses writes. */
const fallback = new Map<string, QuickSwitcherRecents>();

const strings = (value: unknown, limit: number, maxLength: number): ReadonlyArray<string> =>
  Array.isArray(value)
    ? [
        ...new Set(
          value.filter(
            (item): item is string =>
              typeof item === "string" && item.trim() !== "" && item.length <= maxLength,
          ),
        ),
      ].slice(0, limit)
    : [];

/** What `raw` (stored JSON) says, each field checked; empty lists for anything else. */
export function parseQuickSwitcherRecents(raw: string | null): QuickSwitcherRecents {
  if (raw === null) {
    return noRecents;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return noRecents;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return noRecents;
  }
  return {
    channelIds: strings(
      "channelIds" in parsed ? parsed.channelIds : undefined,
      recentChannelsLimit,
      // Ids are short; anything longer is not one.
      200,
    ),
    searches: strings(
      "searches" in parsed ? parsed.searches : undefined,
      recentSearchesLimit,
      searchMaxQueryLength,
    ),
    // Missing from what an app from before docs here stored: none.
    docIds: strings("docIds" in parsed ? parsed.docIds : undefined, recentDocsLimit, 200),
  };
}

/** `docId` as the newest recent doc. */
export function withRecentDoc(recents: QuickSwitcherRecents, docId: string): QuickSwitcherRecents {
  if (recents.docIds[0] === docId) {
    return recents;
  }
  return {
    ...recents,
    docIds: [docId, ...recents.docIds.filter((id) => id !== docId)].slice(0, recentDocsLimit),
  };
}

/** `channelId` as the newest recent channel. */
export function withRecentChannel(
  recents: QuickSwitcherRecents,
  channelId: string,
): QuickSwitcherRecents {
  if (recents.channelIds[0] === channelId) {
    return recents;
  }
  return {
    ...recents,
    channelIds: [channelId, ...recents.channelIds.filter((id) => id !== channelId)].slice(
      0,
      recentChannelsLimit,
    ),
  };
}

/** `query` (trimmed) as the newest recent search; the same lists for a blank one. */
export function withRecentSearch(
  recents: QuickSwitcherRecents,
  query: string,
): QuickSwitcherRecents {
  const search = query.trim();
  if (search === "" || search.length > searchMaxQueryLength || recents.searches[0] === search) {
    return recents;
  }
  return {
    ...recents,
    searches: [search, ...recents.searches.filter((kept) => kept !== search)].slice(
      0,
      recentSearchesLimit,
    ),
  };
}

/** The lists without the search `query`. */
export function withoutRecentSearch(
  recents: QuickSwitcherRecents,
  query: string,
): QuickSwitcherRecents {
  return recents.searches.includes(query)
    ? { ...recents, searches: recents.searches.filter((kept) => kept !== query) }
    : recents;
}

/** The lists without any search. */
export function withoutRecentSearches(recents: QuickSwitcherRecents): QuickSwitcherRecents {
  return recents.searches.length === 0 ? recents : { ...recents, searches: [] };
}

/** What the switcher remembers in this workspace of this account. */
export function readQuickSwitcherRecents(
  accountId: string,
  workspaceId: string,
): QuickSwitcherRecents {
  const key = storageKey(accountId, workspaceId);
  const kept = fallback.get(key);
  if (kept !== undefined) {
    return kept;
  }
  try {
    return parseQuickSwitcherRecents(window.localStorage.getItem(key));
  } catch {
    return noRecents;
  }
}

function writeQuickSwitcherRecents(
  accountId: string,
  workspaceId: string,
  recents: QuickSwitcherRecents,
) {
  const key = storageKey(accountId, workspaceId);
  try {
    window.localStorage.setItem(key, JSON.stringify(recents));
    fallback.delete(key);
  } catch {
    // Kept in memory for this run; empty again after a restart.
    fallback.set(key, recents);
  }
}

/**
 * Reads the workspace's lists, changes them with `change` and writes
 * them back, returning what was written: the one way every helper below
 * saves, so a visit and a search never undo each other.
 */
export function updateQuickSwitcherRecents(
  accountId: string,
  workspaceId: string,
  change: (recents: QuickSwitcherRecents) => QuickSwitcherRecents,
): QuickSwitcherRecents {
  const before = readQuickSwitcherRecents(accountId, workspaceId);
  const after = change(before);
  if (after !== before) {
    writeQuickSwitcherRecents(accountId, workspaceId, after);
  }
  return after;
}

export const recordChannelVisit = (accountId: string, workspaceId: string, channelId: string) =>
  updateQuickSwitcherRecents(accountId, workspaceId, (recents) =>
    withRecentChannel(recents, channelId),
  );

export const recordDocVisit = (accountId: string, workspaceId: string, docId: string) =>
  updateQuickSwitcherRecents(accountId, workspaceId, (recents) => withRecentDoc(recents, docId));

export const recordRecentSearch = (accountId: string, workspaceId: string, query: string) =>
  updateQuickSwitcherRecents(accountId, workspaceId, (recents) => withRecentSearch(recents, query));

export const removeRecentSearch = (accountId: string, workspaceId: string, query: string) =>
  updateQuickSwitcherRecents(accountId, workspaceId, (recents) =>
    withoutRecentSearch(recents, query),
  );

export const clearRecentSearches = (accountId: string, workspaceId: string) =>
  updateQuickSwitcherRecents(accountId, workspaceId, withoutRecentSearches);

/**
 * Drops stored quick-switcher recents (visits and searches) belonging to
 * signed-out accounts or workspaces the person has left or been removed from.
 */
export function pruneQuickSwitcherRecents(
  accountsView: AccountsViewEncoded | undefined,
  workspacesView: WorkspacesViewEncoded | undefined,
) {
  if (accountsView === undefined) {
    return;
  }
  const activeAccounts = new Set(usableAccounts(accountsView).map((account) => account.id));
  // For any account whose workspace list is loaded, keep only its listed workspaces.
  const loadedWorkspaces = new Map<string, ReadonlySet<string>>();
  for (const list of workspacesView?.accounts ?? []) {
    if (list.status === "loaded") {
      loadedWorkspaces.set(list.accountId, new Set(list.workspaces.map((ws) => ws.id)));
    }
  }
  const shouldDrop = (key: string) => {
    if (!key.startsWith(storagePrefix)) {
      return false;
    }
    const rest = key.slice(storagePrefix.length);
    // Split on the last `.` because workspace ids are UUIDs (no dots) while account ids may hold dots.
    const dot = rest.lastIndexOf(".");
    if (dot === -1) {
      return false;
    }
    const accountId = rest.slice(0, dot);
    const workspaceId = rest.slice(dot + 1);
    if (!activeAccounts.has(accountId)) {
      return true;
    }
    const allowed = loadedWorkspaces.get(accountId);
    return allowed !== undefined && !allowed.has(workspaceId);
  };
  for (const key of fallback.keys()) {
    if (shouldDrop(key)) {
      fallback.delete(key);
    }
  }
  try {
    const keys: Array<string> = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key !== null && shouldDrop(key)) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore blocked storage.
  }
}

/**
 * Remembers each channel or conversation that comes on screen in the
 * workspace, however it got there: the sidebar, the switcher, Back and
 * Forward, a notification. `channelId` is the one on screen
 * (`WorkspacePageController.location`), `null` where none is.
 */
export function useRecordChannelVisits(
  accountId: string,
  workspaceId: string,
  channelId: string | null,
) {
  useEffect(() => {
    if (channelId !== null) {
      recordChannelVisit(accountId, workspaceId, channelId);
    }
  }, [accountId, workspaceId, channelId]);
}

/**
 * Remembers each doc that comes on screen in Docs, however it got there:
 * the sidebar, a Space's home, the switcher. `docId` is the one open,
 * `null` while none is on screen.
 */
export function useRecordDocVisits(accountId: string, workspaceId: string, docId: string | null) {
  useEffect(() => {
    if (docId !== null) {
      recordDocVisit(accountId, workspaceId, docId);
    }
  }, [accountId, workspaceId, docId]);
}

/** Cleans up recents when accounts sign out or workspaces are left/removed. */
export function usePruneQuickSwitcherRecents(
  accountsView: AccountsViewEncoded | undefined,
  workspacesView: WorkspacesViewEncoded | undefined,
) {
  useEffect(() => {
    pruneQuickSwitcherRecents(accountsView, workspacesView);
  }, [accountsView, workspacesView]);
}
