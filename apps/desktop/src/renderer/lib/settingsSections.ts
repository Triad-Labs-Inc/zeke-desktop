import type { WorkspaceRole } from "@zeke/shared";
import {
  canAddCustomEmoji,
  canChangeLinkPreviews,
  canDeleteWorkspace,
  canManagePublicDocLinks,
} from "@zeke/shared/workspacePermissions";
import {
  BellIcon,
  BotIcon,
  Building2Icon,
  CircleArrowUpIcon,
  FileTextIcon,
  MessageSquareIcon,
  PaletteIcon,
  PlugIcon,
  SettingsIcon,
  SmileIcon,
  UsersIcon,
  UsersRoundIcon,
} from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { SlackMark } from "../components/slack-mark.tsx";
import { StudioSplitIcon } from "../components/studio/studio-split-icon.tsx";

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
   * "Workspace settings" and only while one is selected; the others are
   * the app's, listed under "App".
   */
  readonly group?: "workspace";
  /**
   * `wide` for a section whose content needs 760 pixels, not the reading
   * measure of 640; `centered` for Members, a page of people as wide as
   * that, in the middle of the window.
   */
  readonly width?: "wide" | "centered";
  /**
   * For a workspace section only some may change: whether someone of
   * that role in the selected workspace sees it listed (the rule of
   * `workspacePermissions.ts`). Missing lists it for everyone.
   */
  readonly listedFor?: (role: WorkspaceRole) => boolean;
  /** Other words people look for it by in the quick switcher (⌘K), which never shows them. */
  readonly searchWords?: string;
}

/**
 * The sections of Settings, by id, in the order the list shows them: the
 * app's, then the selected workspace's. Adding a section is one entry
 * here and its content in `settings-page.tsx`.
 */
const settingsSections = {
  general: {
    label: "General",
    icon: SettingsIcon,
    description: "Desktop behavior on this computer.",
  },
  appearance: {
    label: "Appearance",
    icon: PaletteIcon,
    description: "How Zeke looks on this computer only.",
  },
  notifications: { label: "Notifications", icon: BellIcon },
  accounts: {
    label: "Accounts",
    icon: UsersIcon,
    description: "The Google accounts signed in to Zeke on this computer.",
  },
  // Listed only while main says there are any to have (`useConnections`).
  connections: {
    label: "Connections",
    icon: PlugIcon,
    description: "Apps your Studio agents can use, signed in as you.",
    width: "wide",
    searchWords: "apps tools integrations MCP Paper",
  },
  // Listed only while the server has them (`useConnectedAgents`).
  "connected-agents": {
    label: "Connected agents",
    icon: BotIcon,
    description: "Agents outside Zeke that act as you.",
    width: "wide",
    searchWords: "MCP Claude Code Codex ChatGPT Cursor",
  },
  studio: {
    label: "Studio",
    icon: StudioSplitIcon,
    description: "Your private Studio in the selected workspace, on this computer.",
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
  // Everyone's, guests' too: Message, and Leave workspace.
  members: { label: "Members", icon: UsersRoundIcon, group: "workspace", width: "centered" },
  slack: {
    label: "Slack",
    icon: SlackMark,
    description: "Choose which Slack channels appear in Zeke. Messages go both ways.",
    group: "workspace",
    width: "wide",
  },
  messages: {
    label: "Messages",
    icon: MessageSquareIcon,
    description: "For everyone in this workspace.",
    group: "workspace",
    // Its settings, "Show link previews" and the storage, are owners' and admins'.
    listedFor: canChangeLinkPreviews,
  },
  emoji: {
    label: "Emoji",
    icon: SmileIcon,
    description: "Your own emoji, for everyone in this workspace.",
    group: "workspace",
    // The emoji grid and the Slack import table need the room.
    width: "wide",
    // Guests use the emoji, in messages and reactions, but add none.
    listedFor: canAddCustomEmoji,
  },
  docs: {
    label: "Docs",
    icon: FileTextIcon,
    group: "workspace",
    // Every doc's public link, and the workspace's switch: owners and admins.
    listedFor: canManagePublicDocLinks,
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
 * The sections there are to open, in the list's order: the app's, then
 * the selected workspace's that `role` lists (none without a workspace).
 * Settings' own list and the quick switcher both show these.
 */
export const listedSettingsSections = (
  role: WorkspaceRole | undefined,
  hasConnectedAgents: boolean,
  hasConnections: boolean,
): ReadonlyArray<SettingsSection> =>
  settingsSectionIds.filter((id) =>
    settingsSectionOf(id).group === "workspace"
      ? role !== undefined && isWorkspaceSectionListed(id, role)
      : (id !== "connected-agents" || hasConnectedAgents) &&
        (id !== "connections" || hasConnections),
  );

/**
 * The first of the selected workspace's sections someone of `role` sees,
 * where "Workspace settings" opens: Workspace for owners and admins, else
 * Members.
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

/**
 * The section to show after Settings' own workspace switcher moved to a
 * workspace where the person has `role`: the same section when it is
 * listed for them there (an app section always is), else the first of
 * that workspace's sections they see, else General.
 */
export const sectionAfterSwitch = (
  section: SettingsSection,
  role: WorkspaceRole,
): SettingsSection => {
  if (settingsSectionOf(section).group !== "workspace") {
    return section;
  }
  return isWorkspaceSectionListed(section, role)
    ? section
    : (firstWorkspaceSectionFor(role) ?? "general");
};

/** The title of each section's own page, as its page and its button say it. */
export const settingsSubpageLabels: Record<SettingsSubpage, string> = {
  "release-notes": "Release notes",
};
