import { createContext } from "react";
import type { SettingsSection } from "./settingsSections.ts";

/**
 * Opens Settings at a section from deep inside the workspace's page, such
 * as the message box's storage notice; `null` outside the app shell (a
 * lone box in a test), where nothing opens.
 */
export const OpenSettingsContext = createContext<((section: SettingsSection) => void) | null>(null);
