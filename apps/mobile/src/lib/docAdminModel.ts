import { canManagePublicDocLinks } from "@zeke/shared/workspacePermissions";
import { docDayLabel } from "./docsListModel.ts";
import type { WorkspaceRole } from "./wire.ts";

/**
 * What Workspace settings › Docs shows (Paper M19, the desktop's board
 * A9), as pure functions so Vitest checks them without React Native.
 */

/** Whether the person may see and change the workspace's public links: owners and admins. */
export const canManageDocLinks = (role: WorkspaceRole | null): boolean =>
  role !== null && canManagePublicDocLinks(role);

export const docAdminCopy = {
  notAllowed: "Only owners and admins can change these settings.",
  noLinks: "No docs have a public link.",
  linksOff: "Public links are turned off for this workspace.",
  loadFailed: "Zeke couldn't load the public links. Try again.",
} as const;

/**
 * Who turned a doc's public link on and when (Paper M19): "Turned on by
 * Maya Chen · 10 Dec", with the year when it is not this year's.
 */
export const turnedOnWords = (name: string, enabledAt: string, now: number): string => {
  const at = Date.parse(enabledAt);
  if (Number.isNaN(at)) {
    return `Turned on by ${name}`;
  }
  return `Turned on by ${name} · ${docDayLabel(new Date(at), now)}`;
};

/**
 * What turning the workspace's switch off does to `count` links on, as
 * its confirmation says it; `null` when the list could not be read.
 */
export const turnOffAllWords = (count: number | null): string =>
  `This turns off ${count === null ? "any active public links" : count === 1 ? "1 active public link" : `${count} active public links`} right away. Anyone with those addresses will see a page that isn't there, and turning public links back on later won't bring those addresses back.`;
