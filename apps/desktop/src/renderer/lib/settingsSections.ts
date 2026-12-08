import type { WorkspaceRole } from "@zeke/shared";
import {
  canAddCustomEmoji,
  canChangeLinkPreviews,
  canDeleteWorkspace,
} from "@zeke/shared/workspacePermissions";
import {
  BellIcon,
  Building2Icon,
  CircleArrowUpIcon,
  MessageSquareIcon,
  SettingsIcon,
  SmileIcon,
  UsersIcon,
} from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { SlackMark } from "../components/slack-mark.tsx";

/** What the list and the page show of one section of Settings. */
export interface SettingsSectionEntry {
  readonly label: string;
  readonly icon: ComponentType<SVGProps<SVGSVGElement>>;
  /**
   * The line under the page title, for a section that needs one. Slack's
   * shows only while the selected workspace is connected (`settings-page.tsx`).
   */
  readonly description?: string;
  /**
   * `workspace` for a section of the selected workspace's, listed under
   * its name and only while one is selected; the others are the app's.
   */
  readonly group?: "workspace";
  /** `wide` for a section whose content needs 760 pixels, not 600. */
  readonly width?: "wide";
  /**
   * For a workspace section only some may change: whether someone of
   * that role in the selected workspace sees it listed (the rule of
   * `workspacePermissions.ts`). Missing lists it for everyone.
   */
  readonly listedFor?: (role: WorkspaceRole) => boolean;
}

/**
 * The sections of Settings, by id, in the order the list shows them: the
 * app's, then the selected workspace's. Adding a section is one entry
 * here and its content in `settings-page.tsx`.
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
  workspace: {
    label: "Workspace",
    icon: Building2Icon,
    description: "Manage this workspace.",
    group: "workspace",
    // Deleting the workspace is for owners and admins.
    listedFor: canDeleteWorkspace,
  },
  slack: {
    label: "Slack",
    icon: SlackMark,
    description: "Choose which Slack channels appear in Zeke. Messages go both ways.",
    group: "workspace",
    width: "wide",
  },
  emoji: {
    label: "Emoji",
    icon: SmileIcon,
    description: "Your own emoji, for everyone in this workspace.",
    group: "workspace",
    // Guests use the emoji, in messages and reactions, but add none.
    listedFor: canAddCustomEmoji,
  },
  messages: {
    label: "Messages",
    icon: MessageSquareIcon,
    description: "For everyone in this workspace.",
    group: "workspace",
    // Its settings, "Show link previews" and the storage, are owners' and admins'.
    listedFor: canChangeLinkPreviews,
  },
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
 * Whether the selected workspace's section `id` is listed for someone of
 * `role` there, as its entry's `listedFor` says (everyone without one).
 */
export const isWorkspaceSectionListed = (id: SettingsSection, role: WorkspaceRole): boolean =>
  (settingsSectionOf(id).listedFor ?? (() => true))(role);

/**
 * The first of the selected workspace's sections someone of `role` sees,
 * where "Workspace settings" opens: Workspace for owners and admins.
 */
export const firstWorkspaceSectionFor = (role: WorkspaceRole): SettingsSection | undefined =>
  settingsSectionIds.find(
    (id) => settingsSectionOf(id).group === "workspace" && isWorkspaceSectionListed(id, role),
  );

/**
 * A page inside a section, shown in its place with a back row to the
 * section: Updates' release notes. The list keeps the section selected.
 */
export type SettingsSubpage = "release-notes";

/** The title of each section's own page, as its page and its button say it. */
export const settingsSubpageLabels: Record<SettingsSubpage, string> = {
  "release-notes": "Release notes",
};
