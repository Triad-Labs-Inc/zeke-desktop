import { describe, expect, it } from "vitest";
import { asksAnything, noFilters } from "../src/renderer/lib/channelSearch.ts";
import { scopeLabel, workspaceSearchOf } from "../src/renderer/lib/inChannelFind.ts";
import { customReminderInstant, defaultCustomReminder } from "../src/renderer/lib/reminders.ts";

/*
 * Search inside a channel's pure parts: where it looks, what "Search all
 * workspace" hands on, and when it asks the server anything at all.
 */

describe("Where it looks", () => {
  it("names where it looks, and hands the words on in that channel or conversation", () => {
    const design = { name: "design", isConversation: false };
    const grace = { name: "Grace Hopper", isConversation: true };
    expect(scopeLabel(design)).toBe("in:#design");
    expect(scopeLabel(grace)).toBe("in:Grace Hopper");
    expect(workspaceSearchOf(design, "  deploy ")).toBe("in:#design deploy");
  });
});

describe("Asking", () => {
  it("asks nothing for an empty box with no filter, and something for words or any filter", () => {
    expect(asksAnything("  ", noFilters)).toBe(false);
    expect(asksAnything("deploy", noFilters)).toBe(true);
    expect(asksAnything("", { ...noFilters, pinned: true })).toBe(true);
    expect(asksAnything("", { ...noFilters, hasFile: true })).toBe(true);
    expect(asksAnything("", { ...noFilters, from: { userId: "u-1", name: "Grace" } })).toBe(true);
  });
});

describe("Custom reminder defaults and parsing", () => {
  it("rolls 23:xx defaults to tomorrow at 00:00", () => {
    const late = new Date(2026, 11, 21, 23, 30, 0, 0);
    expect(defaultCustomReminder(late)).toEqual({ day: "2026-12-22", time: "00:00" });
  });

  it("rejects calendar rollover and year 0000", () => {
    expect(customReminderInstant("2026-02-31", "09:00")).toBeNull();
    expect(customReminderInstant("0000-01-01", "09:00")).toBeNull();
    expect(customReminderInstant("2026-12-22", "09:30")).not.toBeNull();
  });
});
