/**
 * Whether a device may send diagnostics, and how its own switch meets the
 * choice the server keeps for each account (`AnalyticsPreference.ts`). The
 * desktop's main process and the mobile app keep one
 * {@link AnalyticsConsent} each and follow these rules; the calls and the
 * storage are theirs.
 *
 * The invariant: diagnostics about an account leave a device only while the
 * device's own switch is on **and** the account's choice, as this device
 * last heard or made it, is on. So:
 *
 * - The person's own switch moves only by their hand. Nothing the server
 *   says turns it on, so an opt-out made offline is never undone.
 * - A choice made here and not yet taken by the server wins over the
 *   server's answer, and is sent before anything is read ({@link undeliveredChoice}).
 *   It is sent for as long as its account is signed in on the device, whichever
 *   account is on screen ({@link undeliveredAccountIds}).
 * - An opt-out made on another device holds here for that account, and only
 *   for it, until the person turns diagnostics on for it on any device.
 * - An account this device has heard nothing of counts as off until the
 *   server answers.
 * - A device that is off is off for everyone using it: an account that
 *   becomes active on it is opted out on the server too, once for each time
 *   the switch was turned off. Turned on again elsewhere afterwards, the
 *   account is on there, and this device stays off.
 */

export interface AccountConsent {
  readonly enabled: boolean;
  /** Whether the server has this choice; `false` for one made here and not yet taken. */
  readonly delivered: boolean;
}

export interface AnalyticsConsent {
  /** The device's own switch. */
  readonly device: boolean;
  /** By account id. */
  readonly accounts: Readonly<Record<string, AccountConsent>>;
}

export const accountConsentOf = (
  consent: AnalyticsConsent,
  accountId: string,
): AccountConsent | undefined =>
  Object.hasOwn(consent.accounts, accountId) ? consent.accounts[accountId] : undefined;

const withAccount = (
  consent: AnalyticsConsent,
  accountId: string,
  account: AccountConsent,
): AnalyticsConsent => ({
  ...consent,
  accounts: { ...consent.accounts, [accountId]: account },
});

/** Whether diagnostics may leave the device while `accountId` (or nobody) is signed in. */
export const consentAllows = (consent: AnalyticsConsent, accountId: string | null): boolean =>
  consent.device && (accountId === null || accountConsentOf(consent, accountId)?.enabled === true);

/** The person moved the switch while `accountId` (or nobody) was signed in. */
export const withChoice = (
  consent: AnalyticsConsent,
  enabled: boolean,
  accountId: string | null,
): AnalyticsConsent => {
  const next: AnalyticsConsent = {
    device: enabled,
    // Turned off: the accounts that were on are told again when they are next active.
    accounts: enabled
      ? consent.accounts
      : Object.fromEntries(
          Object.entries(consent.accounts).filter(([, account]) => !account.enabled),
        ),
  };
  return accountId === null ? next : withAccount(next, accountId, { enabled, delivered: false });
};

/** `accountId` is the account in use now: a device that is off is off for it too. */
export const withActiveAccount = (
  consent: AnalyticsConsent,
  accountId: string,
): AnalyticsConsent =>
  consent.device || accountConsentOf(consent, accountId) !== undefined
    ? consent
    : withAccount(consent, accountId, { enabled: false, delivered: false });

/** The choice to send to the server for `accountId`, or `undefined` when it has the last one. */
export const undeliveredChoice = (
  consent: AnalyticsConsent,
  accountId: string,
): boolean | undefined => {
  const account = accountConsentOf(consent, accountId);
  return account === undefined || account.delivered ? undefined : account.enabled;
};

/** The accounts, in use or not, with a choice the server still has to hear. */
export const undeliveredAccountIds = (consent: AnalyticsConsent): ReadonlyArray<string> =>
  Object.keys(consent.accounts).filter((id) => undeliveredChoice(consent, id) !== undefined);

/**
 * What the server holds for `accountId`: its answer to a read, or to a save
 * of `saved`. A choice made here meanwhile stands, and is still to be sent.
 */
export const withServerChoice = (
  consent: AnalyticsConsent,
  accountId: string,
  enabled: boolean,
  saved?: boolean,
): AnalyticsConsent => {
  const waiting = undeliveredChoice(consent, accountId);
  return waiting !== undefined && waiting !== saved
    ? consent
    : withAccount(consent, accountId, { enabled, delivered: true });
};

/** The account signed out: what the server already has of it is forgotten here. */
export const withoutAccount = (consent: AnalyticsConsent, accountId: string): AnalyticsConsent =>
  accountConsentOf(consent, accountId)?.delivered === true
    ? {
        ...consent,
        accounts: Object.fromEntries(
          Object.entries(consent.accounts).filter(([id]) => id !== accountId),
        ),
      }
    : consent;

/** The accounts as a stored JSON value holds them, or `undefined` when it does not. */
export const readAccountConsents = (value: unknown): AnalyticsConsent["accounts"] | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const accounts: Array<readonly [string, AccountConsent]> = [];
  for (const [id, entry] of Object.entries(value) as ReadonlyArray<readonly [string, unknown]>) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("enabled" in entry) ||
      typeof entry.enabled !== "boolean" ||
      !("delivered" in entry) ||
      typeof entry.delivered !== "boolean"
    ) {
      return undefined;
    }
    accounts.push([id, { enabled: entry.enabled, delivered: entry.delivered }]);
  }
  return Object.fromEntries(accounts);
};
