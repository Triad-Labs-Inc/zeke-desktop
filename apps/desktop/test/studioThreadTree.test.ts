import type { StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import { describe, expect, it } from "vitest";
import {
  growStudioThreadForest,
  isStudioThreadDone,
  isStudioTreeAtWork,
  studioThreadForestOf,
  studioThreadLine,
  type StudioThreadForest,
  type StudioThreadNode,
  studioThreadsInside,
  studioThreadSpokenWords,
} from "../src/renderer/lib/studioThreadTree.ts";
import {
  asksPerson,
  completed,
  fakeRun,
  type FakeThread,
  fakeThread,
  minuteOf,
  pausedBetween,
  running,
} from "./studioThreadFixtures.ts";

const grow = (...threads: ReadonlyArray<FakeThread>) =>
  growStudioThreadForest(threads.map(fakeThread));

const idOf = (node: StudioThreadNode) => node.summary.chat.chatId;
const idsOf = (nodes: ReadonlyArray<StudioThreadNode>) => nodes.map(idOf);

const nodeOf = (forest: StudioThreadForest, id: string): StudioThreadNode => {
  const node = forest.byId.get(id);
  if (node === undefined) throw new Error(`No thread ${id}`);
  return node;
};

const wordsOf = (forest: StudioThreadForest, id: string, row: "main" | "inside" = "inside") => {
  const line = studioThreadLine(nodeOf(forest, id), row);
  return line === null
    ? null
    : [line.words, ...(line.more === null ? [] : [line.more.words])].join(" · ");
};

/** Every thread is reachable from a main one, once. */
const reachable = (forest: StudioThreadForest): ReadonlyArray<string> => {
  const seen: Array<string> = [];
  const queue = [...forest.mains];
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    seen.push(idOf(node));
    queue.push(...node.children);
  }
  return seen.toSorted();
};

describe("growStudioThreadForest", () => {
  it("puts threads inside their parents, started first at the top, at any depth", () => {
    const forest = grow(
      { id: "late", parent: "main", started: 5 },
      { id: "main" },
      { id: "early", parent: "main", started: 2 },
      { id: "deep", parent: "early", root: "main", started: 6 },
      { id: "deeper", parent: "deep", root: "main", started: 7 },
      { id: "other", changed: 1 },
    );
    expect(idsOf(forest.mains)).toEqual(["main", "other"]);
    expect(idsOf(nodeOf(forest, "main").children)).toEqual(["early", "late"]);
    expect(nodeOf(forest, "main").inside.total).toBe(4);
    expect(forest.places.get("deeper")).toEqual({
      mainId: "main",
      parentId: "deep",
      rowId: "early",
    });
    expect(forest.places.get("early")).toEqual({
      mainId: "main",
      parentId: "main",
      rowId: "early",
    });
    expect(forest.places.get("main")).toEqual({ mainId: "main", parentId: null, rowId: "main" });
  });

  it("moves a main thread up when something deep inside it changes", () => {
    const threads: ReadonlyArray<FakeThread> = [
      { id: "old", changed: 1 },
      { id: "sub", parent: "old", started: 1 },
      { id: "deep", parent: "sub", root: "old", started: 1 },
      { id: "recent", changed: 9 },
    ];
    expect(idsOf(grow(...threads).mains)).toEqual(["recent", "old"]);
    const after = grow(
      ...threads.map((thread) => (thread.id === "deep" ? { ...thread, changed: 12 } : thread)),
    );
    expect(idsOf(after.mains)).toEqual(["old", "recent"]);
    expect(nodeOf(after, "old").changedAt).toBe(minuteOf(12));
  });

  it("finds a place for a thread whose parent is settled or gone", () => {
    const forest = grow(
      { id: "main" },
      // Its parent is settled, its main thread is not.
      { id: "kept", parent: "settled", root: "main" },
      { id: "below", parent: "kept", root: "main" },
      // Nothing above it is listed.
      { id: "alone", parent: "gone", root: "gone-too" },
    );
    expect(idsOf(forest.mains).toSorted()).toEqual(["alone", "main"]);
    expect(idsOf(nodeOf(forest, "main").children)).toEqual(["kept"]);
    expect(forest.places.get("kept")?.parentId).toBe("main");
    expect(forest.places.get("alone")?.parentId).toBeNull();
    expect(forest.places.get("below")).toEqual({ mainId: "main", parentId: "kept", rowId: "kept" });
  });

  it("counts one whose parent is settled where Main says, which the list can't tell", () => {
    const forest = grow(
      { id: "main", ...completed },
      { id: "outer", parent: "main", ...completed },
      { id: "at-work", parent: "settled", root: "main", insideChatId: "outer", ...running },
    );
    expect(idsOf(nodeOf(forest, "outer").children)).toEqual(["at-work"]);
    expect(forest.places.get("at-work")?.parentId).toBe("outer");
    expect(isStudioThreadDone(nodeOf(forest, "outer"))).toBe(false);
    expect(nodeOf(forest, "main").inside).toMatchObject({ total: 2, open: 1, finished: 0 });
  });

  it.each([
    ["itself", [{ id: "a", parent: "a" }]],
    [
      "a pair",
      [
        { id: "b", parent: "a", started: 2 },
        { id: "a", parent: "b", started: 1 },
      ],
    ],
    [
      "a ring with a tail",
      [
        { id: "tail", parent: "c", root: "a" },
        { id: "c", parent: "b", root: "a", started: 3 },
        { id: "b", parent: "a", root: "a", started: 2 },
        { id: "a", parent: "c", root: "a", started: 1 },
      ],
    ],
    [
      "a main thread inside one of its own, by the root",
      [
        { id: "a", parent: "gone", root: "b", started: 1 },
        { id: "b", parent: "a", root: "a", started: 2 },
      ],
    ],
  ] satisfies ReadonlyArray<readonly [string, ReadonlyArray<FakeThread>]>)(
    "cuts open a circle of parents and hides nobody: %s",
    (_, threads) => {
      const everyone = threads.map((thread) => thread.id).toSorted();
      const forward = grow(...threads);
      const backward = grow(...threads.toReversed());
      expect(reachable(forward)).toEqual(everyone);
      expect(idsOf(forward.mains)).toEqual(["a"]);
      // The order of the list, which changes all the time, does not change the tree.
      expect(idsOf(backward.mains)).toEqual(["a"]);
    },
  );

  it("handles a chain thousands deep", () => {
    const depth = 5_000;
    const forest = grow(
      { id: "t0" },
      ...Array.from({ length: depth }, (_, index) => ({
        id: `t${index + 1}`,
        parent: `t${index}`,
        root: "t0",
        ...(index === depth - 1 ? running : completed),
      })),
    );
    expect(nodeOf(forest, "t0").inside).toMatchObject({ total: depth, running: 1, finished: 0 });
    expect(forest.places.get(`t${depth}`)).toEqual({
      mainId: "t0",
      parentId: `t${depth - 1}`,
      rowId: "t1",
    });
    expect(wordsOf(forest, "t1")).toBe("1 working inside");
  });

  it("keeps the node of every thread a change does not reach", () => {
    const before = [
      { id: "main" },
      { id: "a", parent: "main" },
      { id: "a1", parent: "a", root: "main" },
      { id: "b", parent: "main" },
      { id: "other" },
    ].map(fakeThread);
    const forest = growStudioThreadForest(before);
    const after = growStudioThreadForest(
      before.map((summary) =>
        summary.chat.chatId === "a1" ? { ...summary, activeRunStatus: "running" } : summary,
      ),
      forest,
    );
    for (const same of ["b", "other"]) {
      expect(nodeOf(after, same)).toBe(nodeOf(forest, same));
    }
    for (const changed of ["main", "a", "a1"]) {
      expect(nodeOf(after, changed)).not.toBe(nodeOf(forest, changed));
    }
  });

  it("works a list out once, and keeps nodes from one list to the next", () => {
    const source = {
      chats: [fakeThread({ id: "one", activeRunStatus: "queued" })],
      heldMailByChat: {},
      pausedTalks: [],
      activeRuns: [fakeRun("one", "queued")],
      runWaits: {},
    };
    const forest = studioThreadForestOf(source);
    expect(studioThreadForestOf({ ...source })).toBe(forest);
    // A run changes all the time, with its plan; what a row says of it does not.
    const sameWork = { ...source, activeRuns: [fakeRun("one", "queued")] };
    expect(studioThreadForestOf(sameWork)).toBe(forest);
    const next = { ...sameWork, chats: [...source.chats, fakeThread({ id: "two" })] };
    expect(nodeOf(studioThreadForestOf(next), "one")).toBe(nodeOf(forest, "one"));

    const waits = studioThreadForestOf({ ...next, runWaits: { "run-one": "slot" } });
    expect(nodeOf(waits, "one").wait).toBe("slot");
    const held = studioThreadForestOf({ ...next, heldMailByChat: { two: 2 } });
    expect(nodeOf(held, "two").heldMail).toBe(2);
    expect(nodeOf(held, "one").wait).toBeNull();
    const pausedTalks = [paused("two", "elsewhere")];
    expect(nodeOf(studioThreadForestOf({ ...next, pausedTalks }), "two").isPaused).toBe(true);

    // Each change to who waits brings new objects for all that do.
    const limited = (until: string | null) =>
      studioThreadForestOf({
        ...next,
        runWaits: { "run-one": { kind: "limit", provider: "codex", until } },
      });
    const before = limited(null);
    expect(limited(null)).toBe(before);
    expect(limited(minuteOf(9))).not.toBe(before);
    expect(nodeOf(limited(minuteOf(9)), "one").wait).toMatchObject({ until: minuteOf(9) });
  });
});

const paused = (one: string, other: string): StudioPausedTalk => ({
  kind: "pair",
  threads: [
    { chatId: one, title: one },
    { chatId: other, title: other },
  ],
  waiting: 1,
});

/** A finished thread with one inside it, in some state. */
const withDeep = (deep: Partial<FakeThread>) =>
  grow(
    { id: "main" },
    { id: "sub", parent: "main", ...completed },
    { id: "deep", parent: "sub", root: "main", ...deep },
  );

describe("what a row says", () => {
  it("counts threads at work at every level, and a main thread among them", () => {
    const threads: ReadonlyArray<FakeThread> = [
      { id: "main" },
      { id: "page", parent: "main", ...completed },
      { id: "review", parent: "page", root: "main", ...running },
      { id: "check", parent: "page", root: "main", ...running },
      { id: "audience", parent: "main", ...running },
    ];
    const forest = grow(...threads);
    expect(wordsOf(forest, "main", "main")).toBe("3 working");
    expect(wordsOf(forest, "page")).toBe("2 working inside");
    expect(wordsOf(forest, "audience")).toBe("Working");
    expect(studioThreadSpokenWords(nodeOf(forest, "main"))).toEqual(["3 threads working inside"]);

    const withMain = grow(...threads.map((t) => (t.id === "main" ? { ...t, ...running } : t)));
    expect(wordsOf(withMain, "main", "main")).toBe("4 working");
    // Alone at work it is an ordinary thread.
    expect(wordsOf(grow({ id: "solo", ...running }), "solo", "main")).toBe("Working");
  });

  it("says nothing once nothing runs", () => {
    const forest = grow(
      { id: "main", ...completed },
      { id: "a", parent: "main", ...completed },
      { id: "b", parent: "main", lastRunStatus: "cancelled" },
    );
    expect(wordsOf(forest, "main", "main")).toBeNull();
    expect(isStudioTreeAtWork(nodeOf(forest, "main"))).toBe(false);
    expect(wordsOf(forest, "b")).toBe("Stopped");
  });

  it("brings what needs the person up from any depth, before what is at work", () => {
    const forest = grow(
      { id: "main" },
      { id: "page", parent: "main", ...running },
      { id: "review", parent: "page", root: "main", ...completed },
      { id: "deep", parent: "review", root: "main", ...asksPerson },
    );
    expect(wordsOf(forest, "main", "main")).toBe("1 needs an answer · 1 working");
    expect(wordsOf(forest, "page")).toBe("1 needs an answer inside");
    expect(wordsOf(forest, "deep")).toBe("Needs an answer");
    expect(studioThreadLine(nodeOf(forest, "main"), "main")?.tone).toBe("answer");
    expect(studioThreadSpokenWords(nodeOf(forest, "main"))).toEqual([
      "1 question to answer inside",
      "1 thread working inside",
    ]);
  });

  it.each([
    [{ activeRunStatus: "waiting_approval", pendingApprovalCount: 2 }, "2 need approval"],
    [{ lastRunStatus: "interrupted" }, "1 interrupted"],
    [{ lastRunStatus: "failed" }, "1 failed"],
    [{ ...asksPerson, activeRunStatus: "waiting_approval", pendingApprovalCount: 1 }, "2 need you"],
  ] satisfies ReadonlyArray<readonly [Partial<FakeThread>, string]>)(
    "marks the main thread for %o",
    (state, words) => {
      const forest = grow({ id: "main" }, { id: "sub", parent: "main", ...state });
      expect(wordsOf(forest, "main", "main")).toBe(words);
      expect(isStudioTreeAtWork(nodeOf(forest, "main"))).toBe(true);
    },
  );

  it("says a thread's own need and a deeper one, both", () => {
    const forest = grow(
      { id: "main" },
      { id: "sub", parent: "main", lastRunStatus: "interrupted" },
      { id: "deep", parent: "sub", root: "main", ...asksPerson },
    );
    expect(wordsOf(forest, "sub")).toBe("Interrupted · 1 needs an answer inside");
    expect(studioThreadLine(nodeOf(forest, "sub"), "inside")?.more?.tone).toBe("answer");
    expect(wordsOf(forest, "main", "main")).toBe("2 need you");
    const working = grow(
      { id: "main" },
      { id: "sub", parent: "main", lastRunStatus: "failed" },
      { id: "deep", parent: "sub", root: "main", ...running },
    );
    expect(wordsOf(working, "sub")).toBe("Failed · 1 working inside");
  });

  it("does not count a thread that waits its turn as working", () => {
    const queued = { activeRunStatus: "queued", lastRunStatus: "queued" } as const;
    const forest = growStudioThreadForest(
      [
        fakeThread({ id: "main", ...completed }),
        fakeThread({ id: "sub", parent: "main", ...completed }),
        fakeThread({ id: "deep", parent: "sub", root: "main", ...queued }),
        fakeThread({ id: "next", parent: "main", ...queued }),
      ],
      undefined,
      { heldMail: {}, waits: new Map([["deep", "slot"]]), pausedTalks: [] },
    );
    const deep = nodeOf(forest, "deep");
    expect(studioThreadLine(deep, "inside")).toMatchObject({
      words: "Waiting",
      title: "Waiting for a free slot",
    });
    expect(studioThreadSpokenWords(deep)).toEqual(["waiting for a free slot"]);
    expect(nodeOf(forest, "sub").isWorking).toBe(false);
    // One that nothing keeps is about to start.
    expect(wordsOf(forest, "next")).toBe("Queued");
    expect(nodeOf(forest, "next").isWorking).toBe(true);
    expect(nodeOf(forest, "main").inside.running).toBe(0);
    expect(wordsOf(forest, "main", "main")).toBe("Waiting for 2 threads");
  });

  it("brings messages held for the person up from any depth", () => {
    const forest = growStudioThreadForest(
      [
        fakeThread({ id: "main", ...completed }),
        fakeThread({ id: "sub", parent: "main", ...completed }),
        fakeThread({
          id: "deep",
          parent: "sub",
          root: "main",
          ...completed,
          mail: {
            questionsForPerson: 0,
            hasPending: true,
            awaitsThread: false,
            hasPausedMessage: false,
          },
        }),
      ],
      undefined,
      { heldMail: { deep: 2 }, waits: new Map(), pausedTalks: [] },
    );
    expect(wordsOf(forest, "deep")).toBe("Message waiting");
    expect(wordsOf(forest, "sub")).toBe("2 messages waiting inside");
    expect(wordsOf(forest, "main", "main")).toBe("2 messages waiting");
    expect(studioThreadSpokenWords(nodeOf(forest, "main"))).toEqual([
      "2 messages waiting for you inside",
    ]);
    expect(isStudioTreeAtWork(nodeOf(forest, "main"))).toBe(true);
  });

  it("knows a thread with a paused message is not done, before it hears between which two", () => {
    const forest = grow(
      { id: "main", ...completed },
      { id: "sub", parent: "main", ...pausedBetween },
    );
    expect(wordsOf(forest, "sub")).toBe("Paused");
    expect(isStudioThreadDone(nodeOf(forest, "sub"))).toBe(false);
    expect(wordsOf(forest, "main", "main")).toBe("1 paused");
  });

  it("brings threads that wait to hear whether to keep going up from any depth", () => {
    const threads = [
      fakeThread({ id: "main", ...completed }),
      fakeThread({ id: "sub", parent: "main", ...completed }),
      fakeThread({ id: "deep", parent: "sub", root: "main", ...completed }),
      fakeThread({ id: "alone", ...completed }),
    ];
    const between = (one: string, other: string) =>
      growStudioThreadForest(threads, undefined, {
        heldMail: {},
        waits: new Map(),
        pausedTalks: [paused(one, other)],
      });
    const apart = between("deep", "alone");
    expect(wordsOf(apart, "deep")).toBe("Paused");
    expect(wordsOf(apart, "sub")).toBe("1 paused inside");
    expect(wordsOf(apart, "main", "main")).toBe("1 paused");
    expect(wordsOf(apart, "alone", "main")).toBe("Paused");
    expect(studioThreadSpokenWords(nodeOf(apart, "main"))).toEqual(["1 paused thread inside"]);
    expect(isStudioTreeAtWork(nodeOf(apart, "main"))).toBe(true);
    expect(wordsOf(between("main", "deep"), "main", "main")).toBe("2 paused");
  });

  it("leaves a main thread's own failure to its conversation", () => {
    const forest = grow({ id: "main", lastRunStatus: "failed" });
    expect(wordsOf(forest, "main", "main")).toBeNull();
    expect(isStudioTreeAtWork(nodeOf(forest, "main"))).toBe(false);
  });

  it("is done only when everything inside is, and waits until then", () => {
    const queued = withDeep({ activeRunStatus: "queued", lastRunStatus: "queued" });
    expect(isStudioThreadDone(nodeOf(queued, "sub"))).toBe(false);
    expect(wordsOf(queued, "sub")).toBe("Waiting for 1 thread");
    expect(wordsOf(queued, "main", "main")).toBe("Waiting for 1 thread");
    // Something on its way to it, or a question to its parent, keeps a thread open too.
    for (const mail of [
      { questionsForPerson: 0, hasPending: true, awaitsThread: false, hasPausedMessage: false },
      { questionsForPerson: 0, hasPending: false, awaitsThread: true, hasPausedMessage: false },
    ]) {
      expect(isStudioThreadDone(nodeOf(withDeep({ ...completed, mail }), "sub"))).toBe(false);
    }
    expect(isStudioThreadDone(nodeOf(withDeep(completed), "sub"))).toBe(true);
    expect(isStudioThreadDone(nodeOf(withDeep({ lastRunStatus: "cancelled" }), "sub"))).toBe(true);
  });
});

describe("studioThreadsInside", () => {
  const forest = grow(
    { id: "main" },
    { id: "work", parent: "main", started: 1, ...running },
    { id: "asks", parent: "main", started: 2, ...asksPerson },
    { id: "done-early", parent: "main", started: 3, changed: 10, ...completed },
    { id: "done-late", parent: "main", started: 4, changed: 20, ...completed },
    // Its own part is done; a thread inside it failed.
    { id: "over-failed", parent: "main", started: 5, ...completed },
    { id: "failed", parent: "over-failed", root: "main", started: 6, lastRunStatus: "failed" },
  );
  const inside = (folded: boolean, keptId: string | null) => {
    const kept = new Set(keptId === null ? [] : [keptId]);
    const { rows, done } = studioThreadsInside(nodeOf(forest, "main"), { folded, kept });
    return [idsOf(rows), idsOf(done)];
  };

  it("keeps finished threads apart, last finished first, unless one inside needs the person", () => {
    expect(inside(false, null)).toEqual([
      ["work", "asks", "over-failed"],
      ["done-late", "done-early"],
    ]);
  });

  it("folded, keeps what needs the person and the open thread", () => {
    expect(inside(true, null)).toEqual([["asks", "over-failed"], []]);
    expect(inside(true, "work")).toEqual([["work", "asks", "over-failed"], []]);
    expect(inside(true, "done-early")).toEqual([["asks", "over-failed", "done-early"], []]);
  });
});
