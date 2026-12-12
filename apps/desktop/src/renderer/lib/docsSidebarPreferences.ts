import { useStoredPreferences } from "./storedPreferences.ts";

/**
 * Which folders and channel groups of the Docs sidebar the person closed,
 * in one workspace of one account, kept in the window's own `localStorage`
 * (`storedPreferences.ts`). Everything starts open.
 */
export interface DocsSidebarPreferences {
  readonly closedFolders: ReadonlyArray<string>;
  readonly closedChannels: ReadonlyArray<string>;
}

const defaultDocsSidebarPreferences: DocsSidebarPreferences = {
  closedFolders: [],
  closedChannels: [],
};

export const docsSidebarStorageKey = (accountId: string, workspaceId: string) =>
  `zeke.docsSidebar.${accountId}.${workspaceId}`;

const stringsOf = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? [...new Set(value.filter((each): each is string => typeof each === "string"))]
    : [];

/** What `raw` (stored JSON) says, each field checked; everything open for anything else. */
export function parseDocsSidebarPreferences(raw: string | null): DocsSidebarPreferences {
  if (raw === null) {
    return defaultDocsSidebarPreferences;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultDocsSidebarPreferences;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return defaultDocsSidebarPreferences;
  }
  return {
    closedFolders: stringsOf("closedFolders" in parsed ? parsed.closedFolders : undefined),
    closedChannels: stringsOf("closedChannels" in parsed ? parsed.closedChannels : undefined),
  };
}

/** `list` with `id` in it when `closed`, else without it. */
const withClosed = (list: ReadonlyArray<string>, id: string, closed: boolean) =>
  closed ? (list.includes(id) ? list : [...list, id]) : list.filter((each) => each !== id);

interface DocsSidebarOpenState {
  readonly isFolderOpen: (folderId: string) => boolean;
  readonly isChannelOpen: (channelId: string) => boolean;
  readonly setFolderOpen: (folderId: string, open: boolean) => void;
  readonly setChannelOpen: (channelId: string, open: boolean) => void;
}

/** The workspace's open folders and channel groups, saved at once as they change. */
export function useDocsSidebarOpenState(
  accountId: string,
  workspaceId: string,
): DocsSidebarOpenState {
  const [preferences, change] = useStoredPreferences(
    docsSidebarStorageKey(accountId, workspaceId),
    parseDocsSidebarPreferences,
  );
  return {
    isFolderOpen: (folderId) => !preferences.closedFolders.includes(folderId),
    isChannelOpen: (channelId) => !preferences.closedChannels.includes(channelId),
    setFolderOpen: (folderId, open) =>
      change({
        ...preferences,
        closedFolders: withClosed(preferences.closedFolders, folderId, !open),
      }),
    setChannelOpen: (channelId, open) =>
      change({
        ...preferences,
        closedChannels: withClosed(preferences.closedChannels, channelId, !open),
      }),
  };
}
