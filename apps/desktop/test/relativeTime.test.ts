import { describe, expect, it, vi } from "vitest";
import { relativeTime } from "../src/renderer/lib/relativeTime.ts";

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
