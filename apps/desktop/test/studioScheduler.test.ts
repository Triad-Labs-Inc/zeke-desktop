import type { StudioRunOrigin } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { type QueuedRunEntry, StudioRunScheduler } from "../src/main/studio/studioScheduler.ts";
import { personRunsBeforeAgentRun } from "../src/main/studio/studioRunOrder.ts";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";

const scope = { accountId: "acct-a", workspaceId: "00000000-0000-4000-8000-000000000001" };

const queued = (
  runId: string,
  options: {
    readonly chatId?: string;
    readonly origin?: StudioRunOrigin;
    readonly isFromPerson?: boolean;
    readonly checkoutKey?: string;
    readonly scopeKey?: string;
  } = {},
): QueuedRunEntry => ({
  scope,
  scopeKey: options.scopeKey ?? "scope-a",
  chatId: options.chatId ?? `chat-${runId}`,
  runId,
  prompt: runId,
  origin: options.origin ?? "studio",
  isFromPerson: options.isFromPerson ?? options.origin !== "delegation",
  target: makeBaseTarget(),
  attachments: [],
  workDir: "/tmp/work",
  resumeGeneration: 0,
  ...(options.checkoutKey !== undefined ? { checkoutKey: options.checkoutKey } : {}),
});

const agent = (runId: string, options: Parameters<typeof queued>[1] = {}) =>
  queued(runId, { ...options, origin: "delegation" });

const makeScheduler = (maxRunning?: number) => {
  const scheduler = new StudioRunScheduler();
  if (maxRunning !== undefined) scheduler.setMaxRunning(maxRunning);
  return scheduler;
};

/** Starts everything that can start now, as the dispatcher does. */
const startAll = (scheduler: StudioRunScheduler): ReadonlyArray<string> => {
  const started: Array<string> = [];
  for (;;) {
    const next = scheduler.popNextDispatchable();
    if (next === undefined) return started;
    scheduler.markStarting(next);
    started.push(next.runId);
  }
};

const enqueueAll = (scheduler: StudioRunScheduler, ...entries: ReadonlyArray<QueuedRunEntry>) => {
  for (const entry of entries) scheduler.enqueue(entry);
};

describe("how many Studio runs work at once", () => {
  it("runs 6 at once until a workspace says otherwise", () => {
    const scheduler = makeScheduler();
    enqueueAll(scheduler, ...["1", "2", "3", "4", "5", "6", "7"].map((id) => queued(id)));
    expect(startAll(scheduler)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(scheduler.runWaits("scope-a")).toEqual({ "7": "slot" });
  });

  it("starts waiting runs when the limit rises, and stops none when it falls", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, queued("1"), queued("2"), queued("3"), queued("4"));
    expect(startAll(scheduler)).toEqual(["1"]);
    scheduler.setMaxRunning(3);
    expect(startAll(scheduler)).toEqual(["2", "3"]);

    scheduler.setMaxRunning(1);
    expect(scheduler.activeMatching(() => true)).toHaveLength(3);
    scheduler.releaseActive("1");
    scheduler.releaseActive("2");
    expect(startAll(scheduler)).toEqual([]);
    scheduler.releaseActive("3");
    expect(startAll(scheduler)).toEqual(["4"]);
  });

  it("has one limit and one count for the runs of every open workspace", () => {
    const scheduler = makeScheduler(2);
    enqueueAll(
      scheduler,
      queued("b1", { scopeKey: "scope-b" }),
      queued("a1"),
      queued("b2", { scopeKey: "scope-b" }),
      queued("a2"),
    );
    expect(startAll(scheduler)).toEqual(["b1", "a1"]);
    expect(scheduler.runWaits("scope-a")).toEqual({ a2: "slot" });
    expect(scheduler.runWaits("scope-b")).toEqual({ b2: "slot" });
  });
});

describe("a run waiting for the person's approval", () => {
  it("frees its slot, and takes it back over the limit when answered", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, queued("1"), queued("2"), queued("3"));
    startAll(scheduler);
    scheduler.approvalAsked("1", "approval-1");
    expect(startAll(scheduler)).toEqual(["2"]);

    scheduler.approvalClosed("1", "approval-1");
    expect(scheduler.activeMatching(() => true).map(({ runId }) => runId)).toEqual(["1", "2"]);
    scheduler.releaseActive("2");
    expect(startAll(scheduler)).toEqual([]);
    scheduler.releaseActive("1");
    expect(startAll(scheduler)).toEqual(["3"]);
  });

  it("holds no slot while any of several approvals is open", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, queued("1"), queued("2"), queued("3"));
    startAll(scheduler);
    scheduler.approvalAsked("1", "approval-1");
    scheduler.approvalAsked("1", "approval-2");
    scheduler.approvalClosed("1", "approval-1");
    expect(startAll(scheduler)).toEqual(["2"]);
  });

  it("still keeps its chat and its shared checkout to itself", () => {
    const scheduler = makeScheduler(6);
    enqueueAll(
      scheduler,
      queued("1", { chatId: "chat", checkoutKey: "/repo" }),
      queued("2", { chatId: "chat", checkoutKey: "/repo" }),
      queued("3", { checkoutKey: "/repo" }),
    );
    expect(startAll(scheduler)).toEqual(["1"]);
    scheduler.approvalAsked("1", "approval-1");
    expect(startAll(scheduler)).toEqual([]);
    // The follow-up in the same chat is behind its own chat's run, not waiting for a slot.
    expect(scheduler.runWaits("scope-a")).toEqual({ "3": "folder" });
  });
});

describe("who gets the next free slot", () => {
  it("starts the person's runs before an agent's, first come first served in each group", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, queued("busy"));
    startAll(scheduler);
    enqueueAll(scheduler, agent("a1"), agent("a2"), queued("p1"), queued("p2"));
    const order: Array<string> = [];
    let running = "busy";
    for (let turn = 0; turn < 4; turn += 1) {
      scheduler.releaseActive(running);
      const [next] = startAll(scheduler);
      if (next === undefined) break;
      order.push(next);
      running = next;
    }
    expect(order).toEqual(["p1", "p2", "a1", "a2"]);
  });

  it("lets the first agent run go after a few of the person's, however many more they send", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, agent("a1"), agent("a2"));
    const order: Array<string> = [];
    for (let turn = 0; turn < 8; turn += 1) {
      enqueueAll(scheduler, queued(`p${turn}`));
      const [next] = startAll(scheduler);
      if (next === undefined) break;
      order.push(next);
      scheduler.releaseActive(next);
    }
    // One turn in four, so agent runs that have waited long never hold the person up together.
    expect(personRunsBeforeAgentRun).toBe(3);
    expect(order).toEqual(["p0", "p1", "p2", "a1", "p3", "p4", "p5", "a2"]);
  });

  it("holds across workspaces, however much one of them always has queued", () => {
    const scheduler = makeScheduler(2);
    const inB = { scopeKey: "scope-b" };
    enqueueAll(scheduler, agent("b0", inB), agent("b1", inB), agent("b2", inB));
    const running = [...startAll(scheduler)];
    enqueueAll(scheduler, queued("mine"), agent("theirs"));
    const order: Array<string> = [];
    for (let turn = 3; turn < 8; turn += 1) {
      enqueueAll(scheduler, agent(`b${turn}`, inB));
      const finished = running.shift();
      if (finished === undefined) break;
      scheduler.releaseActive(finished);
      const started = startAll(scheduler);
      running.push(...started);
      order.push(...started);
    }
    expect(order).toEqual(["mine", "b2", "theirs", "b3", "b4"]);
  });

  it("does not starve an agent run in a shared checkout the person keeps using", () => {
    const scheduler = makeScheduler(2);
    enqueueAll(scheduler, queued("p", { checkoutKey: "/repo" }));
    startAll(scheduler);
    enqueueAll(scheduler, agent("a", { checkoutKey: "/repo" }));
    let running = "p";
    const order: Array<string> = [];
    for (let turn = 0; turn < 4; turn += 1) {
      enqueueAll(scheduler, queued(`p${turn}`, { checkoutKey: "/repo" }));
      expect(startAll(scheduler)).toEqual([]);
      scheduler.releaseActive(running);
      const [next] = startAll(scheduler);
      if (next === undefined) break;
      order.push(next);
      running = next;
    }
    expect(order).toEqual(["p0", "p1", "p2", "a"]);
  });

  it("counts an agent's run the person asked for again as the person's", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, agent("a"), agent("retried", { isFromPerson: true }));
    expect(startAll(scheduler)).toEqual(["retried"]);
  });

  it("keeps a chat's own turns in order, and moves the person's chat ahead for them", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(
      scheduler,
      agent("other"),
      agent("report", { chatId: "chat" }),
      queued("typed", { chatId: "chat" }),
    );
    expect(startAll(scheduler)).toEqual(["report"]);
    scheduler.releaseActive("report");
    expect(startAll(scheduler)).toEqual(["typed"]);
    scheduler.releaseActive("typed");
    expect(startAll(scheduler)).toEqual(["other"]);
  });

  it("puts a run back in its place when stopping it could not be saved", () => {
    const scheduler = makeScheduler(1);
    enqueueAll(scheduler, queued("1"), queued("2"), queued("3"));
    startAll(scheduler);
    const removed = scheduler.removeQueuedMatching("2", () => true);
    expect(removed?.index).toBe(0);
    if (removed === undefined) return;
    scheduler.requeueAt(removed.entry, removed.index);
    scheduler.releaseActive("1");
    expect(startAll(scheduler)).toEqual(["2"]);
  });
});
