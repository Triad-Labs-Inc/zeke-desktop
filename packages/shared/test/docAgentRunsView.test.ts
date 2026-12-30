import { describe, expect, it } from "vitest";
import {
  type ClosedDocAgentRuns,
  closedDocAgentRunsIn,
  docAgentRunLine,
  type DocAgentRunDetailShown,
  type DocAgentRunShown,
  docAgentShowWords,
  makeDocAgentRuns,
  withClosedDocAgentRuns,
} from "../src/docAgentRunsView.ts";

const now = Date.parse("2026-12-28T12:00:00.000Z");
const day = 24 * 60 * 60 * 1_000;
const before = (millis: number) => new Date(now - millis).toISOString();
const jonah = { userId: "jonah", name: "Jonah Reyes" };

const runOf = (id: string, extra: Partial<DocAgentRunShown> = {}): DocAgentRunShown => ({
  id,
  agent: "Claude Code",
  person: { userId: "maya", name: "Maya Lind" },
  summary: { added: 1, changed: 2, moved: 0, removed: 0, noun: "paragraph", renamed: false },
  changedAt: before(60_000),
  undone: null,
  ...extra,
});
const undone = (extra: Partial<NonNullable<DocAgentRunShown["undone"]>> = {}) => ({
  restored: 2,
  removed: 0,
  edited: 1,
  tied: 0,
  onlyCopy: 0,
  stillThere: 0,
  title: null,
  editors: [jonah],
  isEditorUnknown: false,
  at: before(1_000),
  ...extra,
});
const detailOf = (run: DocAgentRunShown, blockId = "1:1"): DocAgentRunDetailShown => ({
  run,
  marks: [{ key: "0", kind: "changed", blockId, before: null, above: [], below: [] }],
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A doc whose server lists `runs`, with every answer at once unless a test holds it. */
const world = (first: ReadonlyArray<DocAgentRunShown>, closed: ClosedDocAgentRuns = {}) => {
  const state = {
    runs: first,
    blockId: "1:1",
    refused: false,
    undoTo: undone(),
    listed: 0,
    reads: 0,
    holdList: undefined as Promise<void> | undefined,
    /** Holds back the answer of each read that starts while it is set. */
    holdRead: undefined as Promise<void> | undefined,
    saved: undefined as ClosedDocAgentRuns | undefined,
  };
  const refusal = { status: "error", message: "Not now." } as const;
  const runs = makeDocAgentRuns({
    list: async () => {
      state.listed += 1;
      const answer = state.runs;
      await state.holdList;
      return state.refused ? refusal : { status: "done", value: { runs: answer } };
    },
    read: async (id) => {
      state.reads += 1;
      const run = state.runs.find((each) => each.id === id);
      const answer =
        run === undefined || state.refused
          ? refusal
          : ({ status: "done", value: detailOf(run, state.blockId) } as const);
      await state.holdRead;
      return answer;
    },
    undo: (id) => {
      if (state.refused) return Promise.resolve(refusal);
      state.runs = state.runs.map((run) =>
        run.id === id ? { ...run, undone: state.undoTo } : run,
      );
      return Promise.resolve({
        status: "done",
        value: detailOf(state.runs.find((run) => run.id === id)!),
      });
    },
    closed,
    saveClosed: (next) => {
      state.saved = next;
    },
    now: () => now,
  });
  const lines = () => runs.get().runs.map(({ id }) => id);
  return { runs, state, lines };
};

describe("what agents changed in an open doc", () => {
  it("says who, how much and with what, and once undone what stays", () => {
    const run = runOf("a");
    expect(docAgentRunLine(run, "ada")).toBe("Maya changed 3 things with Claude Code");
    expect(docAgentShowWords(run, false)).toBe("Show changes");
    expect(docAgentShowWords(run, true)).toBe("Hide changes");
    const left = { ...run, undone: undone() };
    expect(docAgentRunLine(left, "ada")).toBe("2 changes undone. 1 kept, because Jonah edited it.");
    expect(docAgentRunLine(left, "jonah")).toBe("2 changes undone. 1 kept, because you edited it.");
    expect(docAgentShowWords(left, false)).toBe("Show it");
    expect(docAgentShowWords({ ...run, undone: undone({ edited: 2 }) }, true)).toBe("Hide them");
    expect(docAgentShowWords({ ...run, undone: undone({ edited: 0 }) }, false)).toBeNull();
    // The doc's name is no block that could be shown.
    const named = undone({ edited: 0, title: "kept" });
    expect(docAgentShowWords({ ...run, undone: named }, false)).toBeNull();
  });

  it("offers to show no more of a whiteboard than is on it", () => {
    const summary = {
      kind: "whiteboard",
      added: { sticky: 1 },
      moved: {},
      changed: {},
      deleted: { text: 2 },
      renamed: true,
    } as const;
    const run = runOf("a", { summary });
    expect(docAgentRunLine(run, "ada")).toBe(
      "Maya added 1 note, deleted 2 texts and renamed the board with Claude Code",
    );
    expect(docAgentShowWords(run, false)).toBe("Show changes");
    const onlyGone = { ...run, summary: { ...summary, added: {} } };
    expect(docAgentShowWords(onlyGone, false)).toBeNull();
    const kept = (gone: number) => ({ ...run, undone: undone({ edited: 2, gone }) });
    expect(docAgentShowWords(kept(1), false)).toBe("Show it");
    expect(docAgentShowWords(kept(2), false)).toBeNull();
  });

  it("offers to show no more of a deck or a workbook than is in it", () => {
    const none = { added: 0, changed: 0, moved: 0, removed: 2, renamed: true };
    const deck = { ...none, kind: "slides" } as const;
    const workbook = { ...none, kind: "sheets", cells: 0, charts: 0, namedRanges: 1 } as const;
    for (const summary of [deck, workbook]) {
      expect(docAgentShowWords(runOf("a", { summary }), false)).toBeNull();
    }
    for (const summary of [
      { ...deck, moved: 1 },
      { ...workbook, cells: 1 },
    ]) {
      const run = runOf("a", { summary });
      expect(docAgentShowWords(run, false)).toBe("Show changes");
      const kept = (gone: number) => ({ ...run, undone: undone({ edited: 3, gone }) });
      expect(docAgentRunLine(kept(1), "ada")).toBe(
        "2 changes undone. 3 kept, because Jonah edited them.",
      );
      expect(docAgentShowWords(kept(1), false)).toBe("Show them");
      expect(docAgentShowWords(kept(3), false)).toBeNull();
    }
  });

  it("lists those of the last week that nobody closed and are not wholly undone", async () => {
    const { runs, lines } = world(
      [
        runOf("new"),
        runOf("closed"),
        runOf("old", { changedAt: before(7 * day) }),
        runOf("gone", { undone: undone({ edited: 0 }) }),
        runOf("kept", { undone: undone() }),
      ],
      { closed: before(60_000) },
    );
    await runs.refresh();
    expect(lines()).toEqual(["new", "kept"]);
  });

  it("reads where the changes are only when asked, and again once they are others", async () => {
    const { runs, state } = world([runOf("a"), runOf("b")]);
    await runs.refresh();
    expect(state.reads).toBe(0);
    await runs.open("a");
    expect(runs.get().openRunId).toBe("a");
    const first = runs.get().marks;
    expect(first).toEqual([
      expect.objectContaining({
        blockId: "1:1",
        group: "a",
        by: "Claude Code",
        isOpen: true,
        canCopy: false,
      }),
    ]);

    await runs.refresh();
    await settled();
    expect(state.reads).toBe(1);
    // The same array, so that the doc draws nothing anew.
    expect(runs.get().marks).toBe(first);

    state.runs = [runOf("a", { changedAt: before(10) }), runOf("b")];
    state.blockId = "1:9";
    await runs.refresh();
    await settled();
    expect(state.reads).toBe(2);
    expect(runs.get().marks[0]?.blockId).toBe("1:9");

    await runs.open(null);
    expect(runs.get()).toMatchObject({ openRunId: null, marks: [] });
  });

  it("undoes, says what stays, and shows it with a way to copy", async () => {
    const { runs, state, lines } = world([runOf("a")]);
    await runs.refresh();
    await runs.open("a");
    await runs.undo("a");
    expect(runs.get()).toMatchObject({ busyRunId: null, openRunId: null, marks: [] });
    expect(runs.get().runs[0]?.undone?.edited).toBe(1);
    await runs.open("a");
    expect(runs.get().marks[0]?.canCopy).toBe(true);

    // One undone whole says so on this screen, and on no other.
    state.runs = [runOf("b")];
    state.undoTo = undone({ edited: 0 });
    await runs.refresh();
    await runs.undo("b");
    expect(lines()).toEqual(["b"]);
    const other = world(state.runs);
    await other.runs.refresh();
    expect(other.lines()).toEqual([]);
  });

  it("shows no list asked for before the Undo", async () => {
    const { runs, state } = world([runOf("a")]);
    await runs.refresh();
    const { promise, resolve } = Promise.withResolvers<void>();
    state.holdList = promise;
    const slow = runs.refresh();
    const undoing = runs.undo("a");
    await settled();
    expect(runs.get().runs[0]?.undone).not.toBeNull();
    state.holdList = undefined;
    resolve();
    await Promise.all([slow, undoing]);
    await settled();
    expect(runs.get().runs[0]?.undone).not.toBeNull();
    expect(state.listed).toBe(3);
  });

  it("shows nothing read before what it knows by now, whichever answer comes first", async () => {
    const { runs, state } = world([runOf("a")]);
    await runs.refresh();
    const { promise, resolve } = Promise.withResolvers<void>();
    state.holdRead = promise;
    const slow = runs.open("a");
    // Meanwhile someone else undoes it, and that is read at once.
    state.holdRead = undefined;
    state.runs = [runOf("a", { undone: undone() })];
    state.blockId = "1:9";
    await runs.refresh();
    await settled();
    const shown = runs.get();
    expect(shown.runs[0]?.undone).not.toBeNull();
    expect(shown.marks[0]).toMatchObject({ blockId: "1:9", canCopy: true });
    resolve();
    await slow;
    expect(runs.get()).toEqual(shown);
  });

  it("takes no answer that is older than the list, though it was asked for later", async () => {
    const { runs, state } = world([runOf("a", { undone: undone() })]);
    await runs.refresh();
    state.runs = [runOf("a")];
    await runs.open("a");
    expect(runs.get().runs[0]?.undone).not.toBeNull();
    expect(runs.get()).toMatchObject({ openRunId: null, problem: { runId: "a" } });
  });

  it("says why it did not work, beside the run, and what is shown stays", async () => {
    const { runs, state, lines } = world([runOf("a")]);
    await runs.refresh();
    state.refused = true;
    await runs.open("a");
    expect(runs.get()).toMatchObject({
      openRunId: null,
      problem: { runId: "a", message: "Not now." },
    });
    await runs.undo("a");
    expect(runs.get()).toMatchObject({
      busyRunId: null,
      problem: { runId: "a", message: "Not now." },
    });
    await runs.refresh();
    expect(lines()).toEqual(["a"]);
  });

  it("closes a line for good, until the same turn changes more", async () => {
    const { runs, state, lines } = world([runOf("a"), runOf("b")], { forgotten: before(day) });
    await runs.refresh();
    await runs.open("a");
    runs.close("a");
    expect(lines()).toEqual(["b"]);
    expect(runs.get()).toMatchObject({ openRunId: null, marks: [] });
    // What the server let go of is not kept here either.
    expect(state.saved).toEqual({ a: before(60_000) });
    await runs.refresh();
    expect(lines()).toEqual(["b"]);
    state.runs = [runOf("a", { changedAt: before(10) }), runOf("b")];
    await runs.refresh();
    expect(lines()).toEqual(["a", "b"]);
  });

  it("tells nobody once stopped", async () => {
    const { runs } = world([runOf("a")]);
    let told = 0;
    runs.subscribe(() => {
      told += 1;
    });
    const reading = runs.refresh();
    runs.stop();
    await reading;
    expect(told).toBe(0);
    expect(runs.get().runs).toEqual([]);
    // A screen that shows the same doc again starts it anew.
    runs.subscribe(() => {
      told += 1;
    });
    await runs.start();
    expect(told).toBeGreaterThan(0);
    expect(runs.get().runs.map(({ id }) => id)).toEqual(["a"]);
  });
});

describe("the closed lines an app keeps", () => {
  it("come back for their doc alone, and are none of what else is there", () => {
    const text = withClosedDocAgentRuns(null, "d1", { a: before(1) });
    const both = withClosedDocAgentRuns(text, "d2", { b: before(2) });
    expect(closedDocAgentRunsIn(both, "d1")).toEqual({ a: before(1) });
    expect(closedDocAgentRunsIn(both, "d2")).toEqual({ b: before(2) });
    for (const broken of [undefined, "", "{", "{}", '[["d1"]]', '[["d1",{"a":7,"b":"soon"}]]']) {
      expect(closedDocAgentRunsIn(broken, "d1")).toEqual({});
    }
  });

  it("are of the last 200 docs", () => {
    let text = "";
    for (let n = 0; n <= 200; n += 1)
      text = withClosedDocAgentRuns(text, `d${n}`, { a: before(1) });
    expect(closedDocAgentRunsIn(text, "d0")).toEqual({});
    expect(closedDocAgentRunsIn(text, "d1")).toEqual({ a: before(1) });
  });
});
