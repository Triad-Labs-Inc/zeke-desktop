import { describe, expect, it, vi } from "vitest";
import {
  compactRelativeTime,
  relativeTime,
  shortRelativeTime,
} from "../src/renderer/lib/relativeTime.ts";

// Days are this computer's days; fix the zone so "yesterday" holds.
vi.stubEnv("TZ", "UTC");

const now = new Date("2026-11-25T12:00:00.000Z").getTime();
const minutes = (count: number) => now - count * 60 * 1000;
const hours = (count: number) => minutes(count * 60);

describe("relativeTime", () => {
  it("says just now under a minute, and for a time ahead of the clock", () => {
    expect(relativeTime(now, now)).toBe("just now");
    expect(relativeTime(now - 59_999, now)).toBe("just now");
    expect(relativeTime(now + 5_000, now)).toBe("just now");
  });

  it("counts minutes, then hours, in whole units", () => {
    expect(relativeTime(minutes(1), now)).toBe("1 minute ago");
    expect(relativeTime(minutes(59), now)).toBe("59 minutes ago");
    expect(relativeTime(hours(1), now)).toBe("1 hour ago");
    expect(relativeTime(hours(2) - 1, now)).toBe("2 hours ago");
    expect(relativeTime(hours(23), now)).toBe("23 hours ago");
  });

  it("says yesterday for the day before, then the date", () => {
    expect(relativeTime(hours(30), now)).toBe("yesterday");
    expect(relativeTime(hours(60), now)).toBe("on 23 Nov 2026");
  });
});

const days = (count: number) => hours(count * 24);

describe("shortRelativeTime", () => {
  it("says now under a minute, and for a time ahead of the clock", () => {
    expect(shortRelativeTime(now, now)).toBe("now");
    expect(shortRelativeTime(now - 59_999, now)).toBe("now");
    expect(shortRelativeTime(now + 5_000, now)).toBe("now");
  });

  it("counts minutes, then hours earlier today", () => {
    expect(shortRelativeTime(minutes(2), now)).toBe("2m");
    expect(shortRelativeTime(minutes(59), now)).toBe("59m");
    expect(shortRelativeTime(hours(3), now)).toBe("3h");
    expect(shortRelativeTime(hours(12), now)).toBe("12h");
  });

  it("says Yesterday, then the weekday within a week, then the date", () => {
    expect(shortRelativeTime(hours(13), now)).toBe("Yesterday");
    expect(shortRelativeTime(days(2), now)).toBe("Mon");
    expect(shortRelativeTime(days(6), now)).toBe("Thu");
    expect(shortRelativeTime(days(7), now)).toBe("Nov 18");
    expect(shortRelativeTime(days(330), now)).toBe("Dec 30, 2025");
  });
});

describe("compactRelativeTime", () => {
  it("counts whole minutes, hours and days, then gives the date", () => {
    expect(compactRelativeTime(now + 5_000, now)).toBe("now");
    expect(compactRelativeTime(now - 59_999, now)).toBe("now");
    expect(compactRelativeTime(minutes(2), now)).toBe("2m");
    expect(compactRelativeTime(hours(23), now)).toBe("23h");
    expect(compactRelativeTime(hours(24), now)).toBe("1d");
    expect(compactRelativeTime(days(7) + 1, now)).toBe("6d");
    expect(compactRelativeTime(days(7), now)).toBe("Nov 18");
  });
});
