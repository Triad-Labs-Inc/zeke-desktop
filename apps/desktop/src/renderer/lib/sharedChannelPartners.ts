import type { SlackSharedInvite } from "@zeke/shared";
import { externalCompanyOf } from "@zeke/shared/externalCompanies";

/**
 * Who a Slack Connect channel is shared with, for the line after its
 * heading. No React here, so tests call it directly.
 */

interface MessageWithSlackAuthor {
  readonly slackAuthor?:
    { readonly kind: "person" | "app"; readonly company: string | null } | undefined;
}

/**
 * The distinct companies of the channel's partners, in the order they
 * first wrote: the companies Slack named for the people of another company
 * among the loaded messages, else the company read from the latest
 * external invite's email domain (`externalCompanyOf`), unless it was
 * declined. Empty when neither says one.
 */
export const sharedChannelPartners = (
  messages: ReadonlyArray<MessageWithSlackAuthor>,
  sharedInvite: SlackSharedInvite | null | undefined,
): ReadonlyArray<string> => {
  const companies: Array<string> = [];
  for (const message of messages) {
    const author = message.slackAuthor;
    if (author === undefined || author.kind !== "person") {
      continue;
    }
    const company = author.company?.trim();
    if (company !== undefined && company !== "" && !companies.includes(company)) {
      companies.push(company);
    }
  }
  if (companies.length > 0) {
    return companies;
  }
  if (sharedInvite === undefined || sharedInvite === null || sharedInvite.status === "declined") {
    return [];
  }
  const invited = externalCompanyOf(sharedInvite.recipientEmail);
  return invited === null ? [] : [invited];
};

/**
 * "Shared with Acme Design · Zeke Sync", "Shared with Acme Design, Globex
 * · Zeke Sync", or "Shared externally · Zeke Sync" while no partner's
 * company is known.
 */
export const sharedChannelPartnerLabel = (partners: ReadonlyArray<string>): string =>
  partners.length === 0
    ? "Shared externally · Zeke Sync"
    : `Shared with ${partners.join(", ")} · Zeke Sync`;
