import { describe, expect, it } from "vitest";
import {
  type AnalyticsConsent,
  consentAllows,
  readAccountConsents,
  undeliveredAccountIds,
  undeliveredChoice,
  withActiveAccount,
  withChoice,
  withoutAccount,
  withServerChoice,
} from "../src/analyticsConsent.ts";

const fresh: AnalyticsConsent = { device: true, accounts: {} };

/** `accountId` becomes active and the server answers a read, when nothing waits to be sent. */
const session = (consent: AnalyticsConsent, accountId: string, server: boolean) => {
  const active = withActiveAccount(consent, accountId);
  const waiting = undeliveredChoice(active, accountId);
  return waiting === undefined
    ? { consent: withServerChoice(active, accountId, server), server }
    : { consent: withServerChoice(active, accountId, waiting, waiting), server: waiting };
};

describe("analytics consent", () => {
  it("holds an account off until the server answers, and follows its opt-out", () => {
    expect(consentAllows(fresh, null)).toBe(true);
    expect(consentAllows(fresh, "ada")).toBe(false);
    expect(consentAllows(session(fresh, "ada", true).consent, "ada")).toBe(true);
    const off = session(fresh, "ada", false).consent;
    expect(consentAllows(off, "ada")).toBe(false);
    // It is Ada's choice, not the device's.
    expect(consentAllows(off, null)).toBe(true);
    expect(consentAllows(session(off, "bob", true).consent, "bob")).toBe(true);
    // Turned on again on another device.
    expect(consentAllows(session(off, "ada", true).consent, "ada")).toBe(true);
  });

  it("sends an opt-out made offline before it hears the server, and never undoes it", () => {
    const on = session(fresh, "ada", true).consent;
    const offline = withChoice(on, false, "ada");
    expect(consentAllows(offline, "ada")).toBe(false);
    expect(undeliveredChoice(offline, "ada")).toBe(false);
    // A read that was on its way answers the old value: dropped.
    expect(withServerChoice(offline, "ada", true)).toBe(offline);
    const next = session(offline, "ada", true);
    expect(next.server).toBe(false);
    expect(undeliveredChoice(next.consent, "ada")).toBeUndefined();
    // Turned on elsewhere: the account is on there, this device stays off.
    const later = session(next.consent, "ada", true);
    expect(later.server).toBe(true);
    expect(consentAllows(later.consent, "ada")).toBe(false);
  });

  it("is off for every account used on a device that is off, told once each", () => {
    const both = session(session(fresh, "ada", true).consent, "bob", true).consent;
    const off = withChoice(both, false, "ada");
    const bob = withActiveAccount(off, "bob");
    expect(undeliveredChoice(bob, "bob")).toBe(false);
    const told = session(off, "bob", true);
    expect(told.server).toBe(false);
    expect(session(told.consent, "bob", true).server).toBe(true);
    // Turned off while signed out counts for whoever signs in.
    expect(session(withChoice(fresh, false, null), "carol", true).server).toBe(false);
  });

  it("turned on, speaks for the account in use alone", () => {
    const off = session(session(fresh, "ada", false).consent, "bob", false).consent;
    const on = withChoice(off, true, "bob");
    expect(consentAllows(on, "bob")).toBe(true);
    expect(undeliveredChoice(on, "bob")).toBe(true);
    expect(session(on, "bob", false).server).toBe(true);
    expect(consentAllows(on, "ada")).toBe(false);
    expect(undeliveredChoice(on, "ada")).toBeUndefined();
    // Turned on while signed out, it speaks for nobody.
    expect(session(withChoice(fresh, true, null), "ada", false).server).toBe(false);
  });

  it("keeps the newest of two choices when the first one's answer comes late", () => {
    const off = withChoice(session(fresh, "ada", true).consent, false, "ada");
    const onAgain = withChoice(off, true, "ada");
    const answered = withServerChoice(onAgain, "ada", false, false);
    expect(answered).toBe(onAgain);
    expect(undeliveredChoice(answered, "ada")).toBe(true);
  });

  it("names every account the server still has to hear about, in use or not", () => {
    expect(undeliveredAccountIds(session(fresh, "ada", true).consent)).toEqual([]);
    const adaOff = withChoice(session(fresh, "ada", true).consent, false, "ada");
    const bobOn = withChoice(withActiveAccount(adaOff, "bob"), true, "bob");
    expect(undeliveredAccountIds(bobOn)).toEqual(["ada", "bob"]);
    expect(undeliveredChoice(bobOn, "ada")).toBe(false);
    expect(undeliveredAccountIds(withServerChoice(bobOn, "ada", false, false))).toEqual(["bob"]);
  });

  it("forgets a signed-out account, but not a choice the server never got", () => {
    const heard = session(fresh, "ada", false).consent;
    expect(withoutAccount(heard, "ada").accounts).toEqual({});
    const waiting = withChoice(heard, false, "ada");
    expect(withoutAccount(waiting, "ada")).toBe(waiting);
  });

  it("reads back what it stored, and nothing malformed", () => {
    const { accounts } = withChoice(session(fresh, "ada", true).consent, false, "bob");
    expect(readAccountConsents(JSON.parse(JSON.stringify(accounts)))).toEqual(accounts);
    for (const bad of [null, [], "x", { ada: true }, { ada: { enabled: 1, delivered: true } }]) {
      expect(readAccountConsents(bad)).toBeUndefined();
    }
  });
});
