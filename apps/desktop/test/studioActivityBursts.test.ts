import type { StudioActivityItem } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  clampContentOffset,
  formatStudioDuration,
  formatStudioElapsed,
  splitStudioTurn,
  studioBurstEndMs,
  studioBurstStartMs,
  type StudioTurnSegment,
} from "../src/renderer/lib/studioActivityBursts.ts";

const step = (
  id: string,
  contentOffset: number | undefined,
  extra: Partial<StudioActivityItem> = {},
): StudioActivityItem => ({
  id,
  kind: "command",
  title: `Run ${id}`,
  detail: null,
  status: "completed",
  startedAt: "2026-12-16T08:00:00.000Z",
  finishedAt: "2026-12-16T08:00:01.000Z",
  ...(contentOffset !== undefined ? { contentOffset } : {}),
  ...extra,
});

const thread = (chatId: string) => ({ startedThread: { chatId, title: chatId } });

/** Segments as `prose:<text>` / `burst:<ids>` for readable expectations. */
const shape = (segments: ReadonlyArray<StudioTurnSegment>) =>
  segments.map((segment) =>
    segment.kind === "prose"
      ? `prose:${segment.text}`
      : segment.kind === "threads"
        ? "threads"
        : `burst:${segment.burst.items.map((item) => item.id).join(",")}`,
  );

describe("splitStudioTurn", () => {
  it("puts one card for all threads of a turn where the first was started", () => {
    const content = "On it.\n\nBoth are at work.";
    const after = "On it.".length;
    expect(
      shape(
        splitStudioTurn(content, [
          step("look", 0),
          step("one", after, thread("a")),
          step("check", after),
          step("two", after, thread("b")),
          step("three", content.length, thread("c")),
          step("last", content.length),
        ]),
      ),
    ).toEqual([
      "burst:look",
      "prose:On it.",
      "threads",
      "burst:check",
      "prose:Both are at work.",
      "burst:last",
    ]);
    // Beside other steps with no words between them, those keep their order around it.
    expect(
      shape(splitStudioTurn("", [step("x", 0), step("t", 0, thread("a")), step("y", 0)])),
    ).toEqual(["burst:x", "threads", "burst:y"]);
  });

  it("is just the prose when there are no steps, and nothing for blank prose", () => {
    expect(shape(splitStudioTurn("Hello.", []))).toEqual(["prose:Hello."]);
    expect(splitStudioTurn("", [])).toEqual([]);
    expect(splitStudioTurn("  \n", [])).toEqual([]);
  });

  it("keeps steps saved without offsets in one burst above the prose", () => {
    const segments = splitStudioTurn("All done.", [step("a", undefined), step("b", undefined)]);
    expect(shape(segments)).toEqual(["burst:a,b", "prose:All done."]);
  });

  it("interleaves bursts and prose in the order they happened", () => {
    const content = "Let me look.\n\nFound two files.\n\nBoth are fine.";
    const second = content.indexOf("Found");
    const third = content.indexOf("Both");
    const segments = splitStudioTurn(content, [
      step("a", 12),
      step("b", 12),
      step("c", second + "Found two files.".length),
      step("d", third),
    ]);
    expect(shape(segments)).toEqual([
      "prose:Let me look.",
      "burst:a,b",
      "prose:Found two files.",
      // Only whitespace between "c" and "d": still one burst.
      "burst:c,d",
      "prose:Both are fine.",
    ]);
    // Joining the prose slices with paragraph breaks reproduces the original content.
    expect(
      segments
        .filter((segment) => segment.kind === "prose")
        .map((segment) => segment.text)
        .join("\n\n"),
    ).toBe(content);
  });

  it("ends in a burst while the agent is working after its last words", () => {
    const segments = splitStudioTurn("Checking.", [step("a", 0), step("b", 9)]);
    expect(shape(segments)).toEqual(["burst:a", "prose:Checking.", "burst:b"]);
  });

  it("joins an offset-less step to the steps before it and never goes backwards", () => {
    const content = "One. Two. Three.";
    const segments = splitStudioTurn(content, [
      step("a", 4),
      step("b", undefined),
      step("c", 2),
      step("d", 9),
    ]);
    expect(shape(segments)).toEqual([
      "prose:One.",
      "burst:a,b,c",
      "prose: Two.",
      "burst:d",
      "prose: Three.",
    ]);
  });

  it("clamps out-of-range offsets and handles empty content", () => {
    expect(shape(splitStudioTurn("Short.", [step("a", 500), step("b", -3)]))).toEqual([
      "prose:Short.",
      "burst:a,b",
    ]);
    expect(shape(splitStudioTurn("", [step("a", 10)]))).toEqual(["burst:a"]);
    expect(shape(splitStudioTurn("", [step("a", Number.NaN)]))).toEqual(["burst:a"]);
  });

  it("never splits a surrogate pair", () => {
    const content = "Go 🚀 now";
    const inside = content.indexOf("🚀") + 1;
    expect(clampContentOffset(content, inside)).toBe(inside - 1);
    const segments = splitStudioTurn(content, [step("a", inside)]);
    expect(shape(segments)).toEqual(["prose:Go ", "burst:a", "prose:🚀 now"]);
  });

  it("strips blank lines at burst seams while preserving horizontal indentation", () => {
    const content = "Before\n\n\n  - indented item\n    next line";
    const offset = "Before\n\n".length;
    const segments = splitStudioTurn(content, [step("a", offset)]);
    expect(shape(segments)).toEqual([
      "prose:Before",
      "burst:a",
      "prose:  - indented item\n    next line",
    ]);
  });

  it("gives stable keys while the prose after the last burst keeps growing", () => {
    const items = [step("a", 4)];
    const before = splitStudioTurn("One.", items).map((segment) => segment.key);
    const after = splitStudioTurn("One. And more", items).map((segment) => segment.key);
    expect(after.slice(0, before.length)).toEqual(before);
  });
});

describe("Studio timing words", () => {
  it("formats the live timer as 0:06, 0:38, then 1m 48s", () => {
    expect(formatStudioElapsed(0)).toBe("0:00");
    expect(formatStudioElapsed(6_400)).toBe("0:06");
    expect(formatStudioElapsed(38_000)).toBe("0:38");
    expect(formatStudioElapsed(108_000)).toBe("1m 48s");
    expect(formatStudioElapsed(-5_000)).toBe("0:00");
    expect(formatStudioElapsed(3_720_000)).toBe("1h 2m");
  });

  it("formats durations as <1s, 24s, 1m 48s, 2m", () => {
    expect(formatStudioDuration(300)).toBe("<1s");
    expect(formatStudioDuration(24_000)).toBe("24s");
    expect(formatStudioDuration(108_000)).toBe("1m 48s");
    expect(formatStudioDuration(120_000)).toBe("2m");
    expect(formatStudioDuration(3_600_000)).toBe("1h");
  });

  it("reads a burst's span from its steps, skipping bad times", () => {
    const items = [
      step("a", 0, { startedAt: "2026-12-16T08:00:05.000Z", finishedAt: null, status: "running" }),
      step("b", 0, {
        startedAt: "2026-12-16T08:00:02.000Z",
        finishedAt: "2026-12-16T08:00:09.000Z",
      }),
      step("c", 0, { startedAt: "not a time", finishedAt: null }),
    ];
    expect(studioBurstStartMs(items)).toBe(Date.parse("2026-12-16T08:00:02.000Z"));
    expect(studioBurstEndMs(items)).toBe(Date.parse("2026-12-16T08:00:09.000Z"));
    expect(studioBurstStartMs([])).toBeNull();
    // Unfinished steps never fabricate an end time from startedAt.
    expect(
      studioBurstEndMs([
        step("still-running", 0, {
          startedAt: "2026-12-16T08:00:05.000Z",
          finishedAt: null,
          status: "running",
        }),
      ]),
    ).toBeNull();
  });
});
