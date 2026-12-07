import type { WorkspaceRole } from "@zeke/shared";
import { roleName } from "./roles.ts";

/**
 * The plain rules behind the channel details drawer (`channel-details-*.tsx`):
 * its tabs, the Members tab's search, a guest's company, and how its dates
 * read. No React here, so tests call them directly.
 */

/** The drawer's tabs, in the order it shows them. */
export const channelDetailsTabs = ["members", "about", "settings"] as const;

export type ChannelDetailsTab = (typeof channelDetailsTabs)[number];

export const channelDetailsTabTitles: Readonly<Record<ChannelDetailsTab, string>> = {
  members: "Members",
  about: "About",
  settings: "Settings",
};

/** What the Members tab's search compares: lower case, spaces around it trimmed. */
export const memberNeedle = (query: string) => query.trim().toLocaleLowerCase();

/** Whether a person matches the Members tab's search, by name, email or role. */
export const matchesMemberSearch = (
  person: { readonly name: string; readonly email: string; readonly role: WorkspaceRole },
  needle: string,
) =>
  needle === "" ||
  person.name.toLocaleLowerCase().includes(needle) ||
  person.email.toLocaleLowerCase().includes(needle) ||
  roleName[person.role].toLocaleLowerCase().includes(needle);

/**
 * Mail providers anyone signs up to: their domain says nothing about where
 * someone works, so no company is shown for them.
 */
const personalMailDomains = new Set([
  "aol.com",
  "fastmail.com",
  "gmail.com",
  "gmx.com",
  "gmx.net",
  "googlemail.com",
  "hey.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mac.com",
  "mail.com",
  "me.com",
  "msn.com",
  "outlook.com",
  "pm.me",
  "proton.me",
  "protonmail.com",
  "yahoo.com",
  "yandex.com",
  "zoho.com",
]);

/** Domains reserved for tests and examples (RFC 2606): never a company. */
const reservedTopLevel = new Set(["example", "invalid", "localhost", "test"]);
const reservedDomains = new Set(["example.com", "example.net", "example.org"]);

/**
 * The company a guest comes from, read from their email's domain
 * ("acme.com"), or `null` for a personal mail provider, a reserved domain,
 * or an address without one. Zeke stores no company for a member: a Slack
 * person's company is never matched to one (`slack_people`).
 */
export const externalCompanyOf = (email: string): string | null => {
  const at = email.lastIndexOf("@");
  if (at < 0) {
    return null;
  }
  const domain = email
    .slice(at + 1)
    .trim()
    .toLocaleLowerCase();
  const topLevel = domain.split(".").at(-1) ?? "";
  if (
    !domain.includes(".") ||
    personalMailDomains.has(domain) ||
    reservedDomains.has(domain) ||
    reservedTopLevel.has(topLevel)
  ) {
    return null;
  }
  return domain;
};

const createdDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

/** A channel's creation date as the About tab says it ("November 1, 2026"), or `null`. */
export const createdDateWords = (createdAt: string | undefined) => {
  if (createdAt === undefined) {
    return null;
  }
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? null : createdDateFormat.format(date);
};
