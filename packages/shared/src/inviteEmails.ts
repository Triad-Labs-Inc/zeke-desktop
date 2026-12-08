/**
 * Rules for email invites shared by the server and the desktop window:
 * limits, address validation, normalization and splitting pasted lists.
 *
 * This file imports nothing at runtime, so the desktop window can use it
 * without bundling Effect.
 */

/** The most email addresses one batch invite request can send to. */
export const maxEmailInvitesPerBatch = 50;

/** The longest email address accepted (RFC 5321 path limit). */
export const maxInviteEmailLength = 254;

/** The longest local part before `@` (RFC 5321). */
const maxLocalPartLength = 64;

/**
 * Per-workspace rate limit for sending email invites (batch + manual resends):
 * at most `emailInvitesPerWindow` emails per `emailInviteWindowSeconds`.
 */
export const emailInvitesPerWindow = 100;

/**
 * Cross-workspace per-user rate limit for sending email invites: at most
 * `emailInvitesPerUserWindow` emails per `emailInviteWindowSeconds`, across
 * all workspaces owned or administered by the same user.
 */
export const emailInvitesPerUserWindow = 150;

/** One hour, the fixed window for email invite rate limits. */
export const emailInviteWindowSeconds = 3600;

/**
 * Plain-language sentence shown when email delivery fails transiently
 * (rate limit, upstream 5xx, network failure).
 */
export const emailInviteTryLaterMessage = "Couldn't send now, try again later.";

/**
 * Conservative email shape: one `@`, printable ASCII local part without spaces
 * or angle brackets, and a dotted domain whose labels start and end with a
 * letter or digit. Rejects control characters, whitespace and malformed dots.
 */
const localPartPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const domainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Normalizes an email address for storage, comparison and delivery. */
export const normalizeInviteEmail = (raw: string) => raw.trim().toLowerCase();

/** Whether `raw` (after trimming) is a valid email address for an invite. */
export const isInviteEmail = (raw: string): boolean => {
  const email = normalizeInviteEmail(raw);
  if (email.length < 3 || email.length > maxInviteEmailLength) {
    return false;
  }
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) {
    return false;
  }
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (
    local.length > maxLocalPartLength ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !localPartPattern.test(local)
  ) {
    return false;
  }
  const labels = domain.split(".");
  if (labels.length < 2) {
    return false;
  }
  const tld = labels[labels.length - 1] ?? "";
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    return false;
  }
  return labels.every((label) => domainLabelPattern.test(label));
};

/** Whether `text` holds a separator between addresses: a comma, semicolon, space or new line. */
export const hasInviteEmailSeparator = (text: string) => /[\s,;]/.test(text);

/**
 * Splits text entered by a person at commas, semicolons, spaces and new
 * lines into its non-empty pieces, as typed, in order.
 */
export const splitInviteEmailInput = (raw: string): ReadonlyArray<string> =>
  raw.split(/[\s,;]+/).filter((piece) => piece !== "");

/**
 * Splits text entered by a person (`splitInviteEmailInput`) into unique
 * normalized valid email addresses (preserving first-seen order)
 * and any tokens that did not look like valid email addresses.
 */
export const parseInviteEmailInput = (
  raw: string,
): {
  readonly emails: ReadonlyArray<string>;
  readonly invalid: ReadonlyArray<string>;
} => {
  const emails: Array<string> = [];
  const invalid: Array<string> = [];
  const seen = new Set<string>();
  const seenInvalid = new Set<string>();
  for (const trimmed of splitInviteEmailInput(raw)) {
    const normalized = normalizeInviteEmail(trimmed);
    if (isInviteEmail(normalized)) {
      if (!seen.has(normalized)) {
        seen.add(normalized);
        emails.push(normalized);
      }
    } else if (!seenInvalid.has(trimmed)) {
      seenInvalid.add(trimmed);
      invalid.push(trimmed);
    }
  }
  return { emails, invalid };
};
