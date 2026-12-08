import { useState } from "react";
import {
  defaultSidebarFilter,
  type SidebarFilter,
  type SidebarSectionKey,
  sidebarSectionKeys,
} from "./sidebarSections.ts";

/**
 * How the person left Home's sidebar in one workspace of one account: the
 * view menu's choices and which sections are collapsed. Kept in the
 * window's own `localStorage`, like `dismissals.ts`: nothing the server or
 * another computer needs. Storage that is blocked, full or holds something
 * else only means the defaults, never an error.
 */
export interface SidebarPreferences {
  readonly filter: SidebarFilter;
  readonly collapsed: ReadonlyArray<SidebarSectionKey>;
}

export const defaultSidebarPreferences: SidebarPreferences = {
  filter: defaultSidebarFilter,
  collapsed: [],
};

const storageKey = (accountId: string, workspaceId: string) =>
  `zeke.sidebar.${accountId}.${workspaceId}`;

/** In-session fallback when `localStorage` refuses writes. */
const fallback = new Map<string, SidebarPreferences>();

const isSectionKey = (value: unknown): value is SidebarSectionKey =>
  sidebarSectionKeys.some((key) => key === value);

/** What `raw` (stored JSON) says, each field checked; the default for anything else. */
export function parseSidebarPreferences(raw: string | null): SidebarPreferences {
  if (raw === null) {
    return defaultSidebarPreferences;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultSidebarPreferences;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return defaultSidebarPreferences;
  }
  const filter: object =
    "filter" in parsed && typeof parsed.filter === "object" && parsed.filter !== null
      ? parsed.filter
      : {};
  const collapsed: unknown = "collapsed" in parsed ? parsed.collapsed : undefined;
  const unreadsOnly: unknown = "unreadsOnly" in filter ? filter.unreadsOnly : undefined;
  const sort: unknown = "sort" in filter ? filter.sort : undefined;
  const showMuted: unknown = "showMuted" in filter ? filter.showMuted : undefined;
  return {
    filter: {
      unreadsOnly:
        typeof unreadsOnly === "boolean" ? unreadsOnly : defaultSidebarFilter.unreadsOnly,
      sort: sort === "recent" || sort === "alphabetical" ? sort : defaultSidebarFilter.sort,
      showMuted: typeof showMuted === "boolean" ? showMuted : defaultSidebarFilter.showMuted,
    },
    collapsed: Array.isArray(collapsed) ? [...new Set(collapsed.filter(isSectionKey))] : [],
  };
}

function readPreferences(key: string): SidebarPreferences {
  const kept = fallback.get(key);
  if (kept !== undefined) {
    return kept;
  }
  try {
    return parseSidebarPreferences(window.localStorage.getItem(key));
  } catch {
    return defaultSidebarPreferences;
  }
}

function writePreferences(key: string, preferences: SidebarPreferences) {
  try {
    window.localStorage.setItem(key, JSON.stringify(preferences));
    fallback.delete(key);
  } catch {
    // Kept in memory for this run; the defaults come back after a restart.
    fallback.set(key, preferences);
  }
}

/** The workspace's sidebar preferences, and how to change them (saved at once). */
export function useSidebarPreferences(
  accountId: string,
  workspaceId: string,
): [preferences: SidebarPreferences, change: (next: SidebarPreferences) => void] {
  const key = storageKey(accountId, workspaceId);
  const [state, setState] = useState(() => ({ key, preferences: readPreferences(key) }));
  // Another workspace: read its own, React's way to follow a value without an effect.
  if (state.key !== key) {
    setState({ key, preferences: readPreferences(key) });
  }
  const preferences = state.key === key ? state.preferences : readPreferences(key);
  const change = (next: SidebarPreferences) => {
    writePreferences(key, next);
    setState({ key, preferences: next });
  };
  return [preferences, change];
}
