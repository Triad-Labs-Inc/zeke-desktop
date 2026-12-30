/**
 * The companies people of other companies are from, for the badges beside guests and for whoever
 * reads a channel shared through Slack. Effect-free, for the window and the server alike.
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

/** What the first letters of a company's name and of its domain have in common. */
const lettersOf = (name: string) => name.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * The companies a Slack channel is shared with, as far as anyone knows: `named` by Slack, and
 * those of the invites nobody declined, by their domain. An invite counts apart from a company
 * that has its name ("Acme Design" and `acme.com`). `hasUnnamed` when there is one more that
 * nothing names; an accepted invite from a personal address is taken for a company named already.
 */
export const companiesSharing = (
  named: ReadonlyArray<string>,
  invites: ReadonlyArray<{ readonly recipientEmail: string; readonly status: string }>,
): { readonly companies: ReadonlyArray<string>; readonly hasUnnamed: boolean } => {
  const companies = new Set(named);
  let hasUnnamed = false;
  for (const { recipientEmail, status } of invites) {
    const domain = externalCompanyOf(recipientEmail);
    if (domain === null) {
      hasUnnamed ||= status !== "accepted" || named.length === 0;
      continue;
    }
    const label = lettersOf(domain.split(".")[0] ?? "");
    if (label === "" || !named.some((company) => lettersOf(company).startsWith(label))) {
      companies.add(domain);
    }
  }
  return { companies: [...companies], hasUnnamed };
};
