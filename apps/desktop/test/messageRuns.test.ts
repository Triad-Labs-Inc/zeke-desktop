import { describe, expect, it } from "vitest";
import { joinRun, spanOfStretch } from "../src/main/messages/messageRuns.ts";

describe("joinRun", () => {
  it("merges what overlaps or touches the run, replaces it after a gap, ignores before one", () => {
    const run = { first: 10, last: 20 };
    expect(joinRun(undefined, { first: 5, last: 6 })).toBe("replace");
    expect(joinRun(run, { first: 21, last: 25 })).toBe("merge");
    expect(joinRun(run, { first: 5, last: 9 })).toBe("merge");
    expect(joinRun(run, { first: 12, last: 14 })).toBe("merge");
    expect(joinRun(run, { first: 1, last: 30 })).toBe("merge");
    expect(joinRun(run, { first: 22, last: 25 })).toBe("replace");
    expect(joinRun(run, { first: 1, last: 8 })).toBe("ignore");
  });
});

describe("spanOfStretch", () => {
  it("answers the span of sorted sequences with no gap, and nothing for any other list", () => {
    expect(spanOfStretch([4, 5, 6])).toEqual({ first: 4, last: 6 });
    expect(spanOfStretch([7])).toEqual({ first: 7, last: 7 });
    expect(spanOfStretch([])).toBeUndefined();
    expect(spanOfStretch([4, 6])).toBeUndefined();
    expect(spanOfStretch([5, 4])).toBeUndefined();
    expect(spanOfStretch([4, 4, 5])).toBeUndefined();
  });
});
