import { describe, expect, it } from "vitest";
import type { StudioRunStatus } from "../src/studioState.ts";
import {
  addStudioThreadToCounts,
  isStudioThreadStateOpen,
  isTracelessStudioRun,
  needsStudioApproval,
  noStudioThreadCounts,
  readStudioReport,
  studioFinalAnswerOf,
  type StudioReportOutcome,
  studioReportOutcomeOf,
  type StudioThreadFacts,
  type StudioThreadState,
  studioThreadStateOf,
  studioThreadStatusOf,
} from "../src/studioThreadProgress.ts";

interface Case {
  readonly name: string;
  readonly facts: Partial<StudioThreadFacts>;
  readonly errorCode?: string;
  readonly openInside?: number;
  readonly state: StudioThreadState;
  readonly status: string;
  /** What its parent is told now; `null` while there is more to come. */
  readonly told: StudioReportOutcome | null;
}

const last = (lastRunStatus: StudioRunStatus): Partial<StudioThreadFacts> => ({ lastRunStatus });

const cases: ReadonlyArray<Case> = [
  { name: "never started", facts: {}, state: "none", status: "not_started", told: null },
  {
    name: "its brief is not read yet",
    facts: { hasWorkWaiting: true },
    state: "queued",
    status: "working",
    told: null,
  },
  {
    name: "at work",
    facts: { ...last("running"), isAtWork: true },
    state: "running",
    status: "working",
    told: null,
  },
  {
    name: "waits for an approval, with a message to read",
    facts: { ...last("waiting_approval"), needsApproval: true, hasWorkWaiting: true },
    state: "waiting",
    status: "waiting_for_person",
    told: null,
  },
  {
    name: "ended its turn to wait for an answer",
    facts: { ...last("completed"), hasOpenQuestion: true },
    state: "waiting",
    status: "waiting_for_person",
    told: null,
  },
  {
    name: "ended its turn with a report from inside still to read",
    facts: { ...last("completed"), hasWorkWaiting: true },
    state: "queued",
    status: "working",
    told: null,
  },
  {
    name: "ended its turn while threads inside go on",
    facts: last("completed"),
    openInside: 2,
    state: "completed",
    status: "waiting_for_threads",
    told: null,
  },
  { name: "done", facts: last("completed"), state: "completed", status: "done", told: "finished" },
  {
    name: "interrupted by a restart",
    facts: last("interrupted"),
    errorCode: "app_restarted",
    state: "interrupted",
    status: "interrupted",
    told: null,
  },
  {
    name: "interrupted, with a message it will not read until the person goes on",
    facts: { ...last("interrupted"), hasWorkWaiting: true },
    errorCode: "app_restarted",
    state: "interrupted",
    status: "interrupted",
    told: null,
  },
  {
    name: "paused by its account's usage limit",
    facts: last("interrupted"),
    errorCode: "provider_limit",
    state: "interrupted",
    status: "interrupted",
    told: null,
  },
  {
    name: "failed",
    facts: last("failed"),
    errorCode: "agent_failed",
    state: "stopped",
    status: "failed",
    told: "failed",
  },
  {
    name: "failed while threads inside go on: its parent must know now",
    facts: last("failed"),
    openInside: 1,
    state: "stopped",
    status: "failed",
    told: "failed",
  },
  {
    name: "a failed start that is tried again",
    facts: { ...last("failed"), hasWorkWaiting: true },
    state: "queued",
    status: "working",
    told: null,
  },
  {
    name: "stopped on purpose",
    facts: last("cancelled"),
    errorCode: "user_stop",
    state: "stopped",
    status: "stopped",
    told: "stopped",
  },
  {
    name: "cut off because its tool was disconnected",
    facts: last("cancelled"),
    errorCode: "provider_disconnected",
    state: "stopped",
    status: "stopped",
    told: "failed",
  },
  {
    name: "cut off as the person settled it",
    facts: last("cancelled"),
    errorCode: "chat_archived",
    state: "stopped",
    status: "stopped",
    told: "settled",
  },
  {
    name: "done, but for a message that waits for the person's word",
    facts: { ...last("completed"), hasPausedMessage: true },
    state: "waiting",
    status: "waiting_for_person",
    told: null,
  },
  {
    name: "stopped or failed, whatever its message waits for",
    facts: { ...last("failed"), hasPausedMessage: true },
    state: "stopped",
    status: "failed",
    told: "failed",
  },
  {
    name: "stopped by the person, with a report from inside still to read",
    facts: { ...last("cancelled"), isHeldByStop: true },
    errorCode: "user_stop",
    state: "waiting",
    status: "waiting_for_person",
    told: null,
  },
  {
    name: "settled, whatever it was at",
    facts: { ...last("interrupted"), isSettled: true, hasWorkWaiting: true },
    openInside: 1,
    state: "settled",
    status: "settled",
    told: "settled",
  },
];

describe("how a thread is doing, and when its parent is told", () => {
  it.each(cases)("$name", ({ facts, errorCode = null, openInside = 0, ...expected }) => {
    const all: StudioThreadFacts = {
      isSettled: false,
      needsApproval: false,
      isAtWork: false,
      hasWorkWaiting: false,
      isHeldByStop: false,
      hasOpenQuestion: false,
      hasPausedMessage: false,
      lastRunStatus: null,
      ...facts,
    };
    const state = studioThreadStateOf(all);
    expect(state).toBe(expected.state);
    const { lastRunStatus } = all;
    const waits = { waitsForParent: false, waitsForLimit: false };
    expect(studioThreadStatusOf({ state, lastRunStatus, openInside, ...waits })).toBe(
      expected.status,
    );
    expect(studioReportOutcomeOf({ state, lastRunErrorCode: errorCode, openInside })).toBe(
      expected.told,
    );

    // A thread that has more to say keeps the one above it from being done, and no other does.
    const above = { ...noStudioThreadCounts };
    addStudioThreadToCounts(above, state, { ...noStudioThreadCounts, open: openInside });
    expect(above.open).toBe(openInside + (isStudioThreadStateOpen(state) ? 1 : 0));
    expect(expected.told !== null && isStudioThreadStateOpen(state)).toBe(false);
    expect(above.finished).toBe(expected.told === "finished" ? 1 : 0);
  });

  it("asks the thread above only when the question is for it", () => {
    const waiting = { state: "waiting", lastRunStatus: "completed", openInside: 0 } as const;
    const waits = { waitsForParent: true, waitsForLimit: false };
    expect(studioThreadStatusOf({ ...waiting, ...waits })).toBe("waiting_for_parent");
  });

  it.each([
    ["queued", "queued", "waiting_for_usage_limit"],
    ["interrupted", "interrupted", "waiting_for_usage_limit"],
    // The person's own message is at work there meanwhile, or asks for them.
    ["running", "running", "working"],
    ["waiting", "completed", "waiting_for_person"],
    ["settled", "interrupted", "settled"],
  ] as const)("says that a %s thread waits for its account", (state, lastRunStatus, status) => {
    const waits = { waitsForParent: false, waitsForLimit: true };
    expect(studioThreadStatusOf({ state, lastRunStatus, openInside: 0, ...waits })).toBe(status);
  });

  it.each([
    ["a wake the person's message made needless", "delegation", "joined_by_message", null, true],
    ["a wake with nothing left to read", "delegation", "nothing_to_deliver", null, true],
    ["a wake the person's Stop kept", "delegation", "kept_by_stop", null, true],
    ["a message taken back", "studio", "user_stop", null, true],
    ["a message stopped at work", "studio", "user_stop", "2026-01-01T00:00:00.000Z", false],
    ["a brief stopped before it was read", "delegation", "user_stop", null, false],
    ["a start that failed", "studio", "runner_unavailable", null, false],
    ["a run that finished", "delegation", null, "2026-01-01T00:00:00.000Z", false],
  ] as const)("looks past %s: %s", (_, origin, errorCode, startedAt, expected) => {
    expect(isTracelessStudioRun({ origin, errorCode, startedAt })).toBe(expected);
  });
});

describe("needsStudioApproval", () => {
  it.each([
    [["waiting_approval"], true, true],
    [["waiting_approval"], false, true],
    // One of several was answered, so the agent works on.
    [["running"], true, true],
    [["running"], false, false],
    [["cancelling"], true, false],
    [["cancelling", "queued"], true, false],
    [[], false, false],
  ] as const)("runs %j with an open approval %s: %s", (runs, isOpen, expected) => {
    expect(needsStudioApproval(runs, isOpen)).toBe(expected);
  });
});

describe("what a report says", () => {
  it("is what was written after the last step, or all of it when that is only a few words", () => {
    const answer = "The answer. ".repeat(50);
    expect(studioFinalAnswerOf(`Looking.\n\n${answer}`, 8)).toEqual({
      text: answer.trim(),
      start: 10,
      endsShort: false,
    });
    expect(studioFinalAnswerOf(`${answer}Done.`, answer.length)).toEqual({
      text: `${answer}Done.`,
      start: 0,
      endsShort: true,
    });
    expect(studioFinalAnswerOf("", 0)).toEqual({ text: "", start: 0, endsShort: true });
  });

  it("reads back what was saved, and anything else as a plain report", () => {
    const saved = { outcome: "failed", branch: "feat/x", more: { from: 3, offset: 40 } };
    expect(readStudioReport({ payload: saved })).toEqual(saved);
    const cut = { ...saved, more: { from: 3, offset: 0, isEnd: true } };
    expect(readStudioReport({ payload: cut })).toEqual(cut);
    const plain = { outcome: "finished", branch: null, more: null };
    for (const payload of [null, "x", { outcome: "?" }, { more: { from: "3" }, branch: 4 }]) {
      expect(readStudioReport({ payload })).toEqual(plain);
    }
  });
});
