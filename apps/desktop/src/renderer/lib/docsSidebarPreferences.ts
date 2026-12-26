import type { DocPlace } from "./arrangedPlaces.ts";
import { useStoredPreferences } from "./storedPreferences.ts";

/**
 * Whether the person closed Personal in the Spaces sidebar, and which of
 * its folders, in one workspace of one account, kept in the window's own
 * `localStorage` (`storedPreferences.ts`). Everything here starts open.
 */
export interface DocsSidebarPreferences {
  readonly closedFolders: ReadonlyArray<string>;
  readonly personalClosed: boolean;
}

const defaultDocsSidebarPreferences: DocsSidebarPreferences = {
  closedFolders: [],
  personalClosed: false,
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
    personalClosed: "personalClosed" in parsed && parsed.personalClosed === true,
  };
}

/** `list` with `id` in it when `closed`, else without it. */
const withClosed = (list: ReadonlyArray<string>, id: string, closed: boolean) =>
  closed ? (list.includes(id) ? list : [...list, id]) : list.filter((each) => each !== id);

interface DocsSidebarOpenState {
  readonly isFolderOpen: (folderId: string) => boolean;
  readonly setFolderOpen: (folderId: string, open: boolean) => void;
  readonly personalOpen: boolean;
  readonly setPersonalOpen: (open: boolean) => void;
  /** Opens Personal, when the place is in it, and the place's folder. */
  readonly openPlace: (place: DocPlace) => void;
}

/** Whether Personal and each folder is open, saved at once as they change. */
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
    setFolderOpen: (folderId, open) =>
      change({
        ...preferences,
        closedFolders: withClosed(preferences.closedFolders, folderId, !open),
      }),
    personalOpen: !preferences.personalClosed,
    setPersonalOpen: (open) => change({ ...preferences, personalClosed: !open }),
    openPlace: ({ kind, folderId }) =>
      change({
        closedFolders:
          folderId === null
            ? preferences.closedFolders
            : withClosed(preferences.closedFolders, folderId, false),
        personalClosed: kind === "personal" ? false : preferences.personalClosed,
      }),
  };
}
