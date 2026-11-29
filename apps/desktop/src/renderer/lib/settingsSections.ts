import {
  BellIcon,
  CircleArrowUpIcon,
  type LucideIcon,
  SettingsIcon,
  UsersIcon,
} from "lucide-react";

/** What the list and the page show of one section of Settings. */
export interface SettingsSectionEntry {
  readonly label: string;
  readonly icon: LucideIcon;
  /** The line under the page title, for a section that needs one. */
  readonly description?: string;
}

/**
 * The sections of Settings, by id, in the order the list shows them.
 * Adding a section is one entry here and its content in
 * `settings-page.tsx`.
 */
const settingsSections = {
  general: { label: "General", icon: SettingsIcon },
  notifications: { label: "Notifications", icon: BellIcon },
  accounts: {
    label: "Accounts",
    icon: UsersIcon,
    description: "The Google accounts signed in to Zeke on this computer.",
  },
  updates: { label: "Updates", icon: CircleArrowUpIcon },
} satisfies Record<string, SettingsSectionEntry>;

export type SettingsSection = keyof typeof settingsSections;

/** Whether `value`, such as a name the main process sent, is one of the sections. */
export const isSettingsSection = (value: unknown): value is SettingsSection =>
  typeof value === "string" && Object.hasOwn(settingsSections, value);

/** The section ids, in the list's order. */
export const settingsSectionIds: ReadonlyArray<SettingsSection> =
  Object.keys(settingsSections).filter(isSettingsSection);

/** The entry of the section `id`. */
export const settingsSectionOf = (id: SettingsSection): SettingsSectionEntry =>
  settingsSections[id];

/**
 * A page inside a section, shown in its place with a back row to the
 * section: Updates' release notes. The list keeps the section selected.
 */
export type SettingsSubpage = "release-notes";

/** The title of each section's own page, as its page and its button say it. */
export const settingsSubpageLabels: Record<SettingsSubpage, string> = {
  "release-notes": "Release notes",
};
