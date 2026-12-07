/**
 * A guest's company, read from their email's domain, for the badges beside
 * guests in the channel details drawer and on the Members page. No React
 * here, so tests call it directly.
 */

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
