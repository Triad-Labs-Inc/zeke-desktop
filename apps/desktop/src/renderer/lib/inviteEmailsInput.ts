import {
  hasInviteEmailSeparator,
  isInviteEmail,
  normalizeInviteEmail,
  splitInviteEmailInput,
} from "@zeke/shared/inviteEmails";

/**
 * The plain rules behind the email invite field's chips
 * (`email-invite-chips.tsx`): text becomes chips at a separator, the same
 * address is one chip, and a chip that is not an address stays, marked,
 * until it is removed. No React here, so tests call them directly.
 */

/** One address in the field, as typed, and whether it can be sent to. */
export interface EmailChip {
  /** Normalized (`normalizeInviteEmail`) when valid, else as typed. */
  readonly value: string;
  readonly valid: boolean;
}

/** The keys that turn what is typed into a chip. */
export const isChipKey = (key: string) => key === "Enter" || key === "," || key === " ";

/** Whether pasted text holds more than one address, or ends one. */
export const hasSeparator = hasInviteEmailSeparator;

/**
 * Adds the addresses in `text` (`splitInviteEmailInput`) after `chips`. An
 * address already there is not added again, whatever its case; nor is the
 * same mistyped text.
 */
export function addChips(chips: ReadonlyArray<EmailChip>, text: string): ReadonlyArray<EmailChip> {
  const seen = new Set(chips.map((chip) => chip.value));
  const added: Array<EmailChip> = [];
  for (const trimmed of splitInviteEmailInput(text)) {
    const valid = isInviteEmail(trimmed);
    const value = valid ? normalizeInviteEmail(trimmed) : trimmed;
    if (seen.has(value)) continue;
    seen.add(value);
    added.push({ value, valid });
  }
  return added.length === 0 ? chips : [...chips, ...added];
}

/** The addresses that can be sent to, in the field's order. */
export const validEmailsOf = (chips: ReadonlyArray<EmailChip>) =>
  chips.filter((chip) => chip.valid).map((chip) => chip.value);

/** The chips that are not addresses, as typed. */
export const invalidEmailsOf = (chips: ReadonlyArray<EmailChip>) =>
  chips.filter((chip) => !chip.valid).map((chip) => chip.value);

/**
 * What is wrong with sending to `chips`, in a sentence, or `null` when
 * nothing is.
 */
export function chipsProblem(chips: ReadonlyArray<EmailChip>, max: number): string | null {
  const invalid = invalidEmailsOf(chips);
  if (invalid.length > 0) {
    const sample = invalid.slice(0, 3).join(", ");
    const more = invalid.length > 3 ? ` and ${invalid.length - 3} more` : "";
    return `Check these email addresses: ${sample}${more}.`;
  }
  if (chips.length === 0) {
    return "Enter at least one email address.";
  }
  if (chips.length > max) {
    return `Enter at most ${max} email addresses at a time.`;
  }
  return null;
}
