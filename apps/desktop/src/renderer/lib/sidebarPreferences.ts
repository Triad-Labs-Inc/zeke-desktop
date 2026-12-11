import {
  defaultSidebarFilter,
  type SidebarFilter,
  type SidebarSectionKey,
  sidebarSectionKeys,
} from "./sidebarSections.ts";
import { useStoredPreferences } from "./storedPreferences.ts";

/**
 * How the person left Home's sidebar in one workspace of one account: the
 * view menu's choices and which sections are collapsed. Kept in the
 * window's own `localStorage` (`storedPreferences.ts`).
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

/** The workspace's sidebar preferences, and how to change them (saved at once). */
export function useSidebarPreferences(
  accountId: string,
  workspaceId: string,
): [preferences: SidebarPreferences, change: (next: SidebarPreferences) => void] {
  return useStoredPreferences(storageKey(accountId, workspaceId), parseSidebarPreferences);
}
