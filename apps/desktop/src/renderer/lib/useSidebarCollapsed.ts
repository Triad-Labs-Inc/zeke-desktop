import { useStoredPreferences } from "./storedPreferences.ts";

const storageKey = "zeke.sidebar-collapsed";
const parseCollapsed = (raw: string | null) => raw === "true";

/**
 * Whether the person hid the sidebar, in every place alike, as its width is.
 * Remembered on this computer and read before the first paint.
 */
export const useSidebarCollapsed = () => useStoredPreferences(storageKey, parseCollapsed);
