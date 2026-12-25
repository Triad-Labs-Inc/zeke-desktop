import { describe, expect, it } from "vitest";
import {
  studioThreadPaneFocusAfter,
  type StudioThreadPaneRow,
  studioThreadPaneRows,
} from "../src/renderer/lib/studioThreadPaneRows.ts";
import {
  growStudioThreadForest,
  studioThreadOwnLine,
  type StudioThreadNode,
} from "../src/renderer/lib/studioThreadTree.ts";
import {
  asksPerson,
  completed,
  type FakeThread,
  fakeThread,
  running,
} from "./studioThreadFixtures.ts";

const nodeIn = (threads: ReadonlyArray<FakeThread>, id: string): StudioThreadNode => {
  const node = growStudioThreadForest(threads.map(fakeThread)).byId.get(id);
  if (node === undefined) throw new Error(`No thread ${id}`);
  return node;
};

const rowsOf = (
  threads: ReadonlyArray<FakeThread>,
  { here = "main", open = [] }: { here?: string; open?: ReadonlyArray<string> } = {},
) => studioThreadPaneRows(nodeIn(threads, "main"), here, (id) => open.includes(id));

/** "2 page" for a row at level 2, "2 (3 done)" for a line. */
const outline = (rows: ReadonlyArray<StudioThreadPaneRow>) =>
  rows.map((row) =>
    row.kind === "done_line"
      ? `${row.level} (${row.done.length} done)`
      : `${row.level} ${row.node.summary.chat.chatId}`,
  );

const tree: ReadonlyArray<FakeThread> = [
  { id: "main", ...completed },
  { id: "page", parent: "main", started: 1, ...completed },
  { id: "review", parent: "page", root: "main", started: 2, ...running },
  { id: "names", parent: "page", root: "main", started: 3, ...completed },
  { id: "readers", parent: "main", started: 4, ...running },
  { id: "dates", parent: "main", started: 5, changed: 6, ...completed },
  { id: "pages", parent: "main", started: 6, changed: 9, ...completed },
  { id: "deep", parent: "dates", root: "main", started: 7, ...completed },
];

describe("studioThreadPaneRows", () => {
  it("lists every depth, with the finished ones behind a line under each thread", () => {
    expect(outline(rowsOf(tree))).toEqual([
      "1 main",
      "2 page",
      "3 review",
      "3 (1 done)",
      "2 readers",
      "2 (2 done)",
    ]);
  });

  it("opens each line on its own, the last to finish first, with what is inside", () => {
    expect(outline(rowsOf(tree, { open: ["main"] })).slice(5)).toEqual([
      "2 (2 done)",
      "2 pages",
      "2 dates",
      "3 (1 done)",
    ]);
  });

  it("keeps the open thread in sight however deep it is behind closed lines", () => {
    expect(outline(rowsOf(tree, { here: "deep" })).slice(5)).toEqual([
      "2 (2 done)",
      "2 dates",
      "3 (1 done)",
      "3 deep",
    ]);
  });

  it("tells each row its place among the ones beside it", () => {
    const places = rowsOf(tree, { open: ["main"] })
      .filter((row) => row.level === 2)
      .map((row) => `${row.position}/${row.setSize}`);
    expect(places).toEqual(["1/5", "2/5", "3/5", "4/5", "5/5"]);
  });

  it("handles a chain thousands deep", () => {
    const depth = 4_000;
    const chain = [
      { id: "main" },
      ...Array.from({ length: depth }, (_, index) => ({
        id: `t${index + 1}`,
        parent: index === 0 ? "main" : `t${index}`,
        root: "main",
        ...running,
      })),
    ];
    const rows = rowsOf(chain, { here: `t${depth}` });
    expect(rows).toHaveLength(depth + 1);
    expect(rows.at(-1)?.level).toBe(depth + 1);
  });
});

const change = (id: string, to: Partial<FakeThread>) =>
  tree.map((thread) => (thread.id === id ? { ...thread, activeRunStatus: null, ...to } : thread));

describe("studioThreadPaneFocusAfter", () => {
  it("stays on a row that is still there", () => {
    const after = rowsOf(change("readers", asksPerson));
    expect(studioThreadPaneFocusAfter(rowsOf(tree), after, "thread:readers")).toBe(
      "thread:readers",
    );
  });

  it("goes to the line that hides the row now", () => {
    const after = rowsOf(change("readers", completed));
    expect(studioThreadPaneFocusAfter(rowsOf(tree), after, "thread:readers")).toBe("done:main");
  });

  it("goes to the line that hides the thread it was inside of", () => {
    const after = rowsOf(change("review", completed));
    expect(studioThreadPaneFocusAfter(rowsOf(tree), after, "thread:review")).toBe("done:main");
    expect(studioThreadPaneFocusAfter(rowsOf(tree), after, "done:page")).toBe("done:main");
  });

  it("goes to the thread a deleted one was inside of, else to the top", () => {
    const after = rowsOf(tree.filter((thread) => thread.id !== "review"));
    expect(outline(after)).not.toContain("3 review");
    // With nothing at work inside, "page" went behind the line itself.
    expect(studioThreadPaneFocusAfter(rowsOf(tree), after, "thread:review")).toBe("done:main");
    const alone = rowsOf([
      { id: "main" },
      { id: "readers", parent: "main", started: 4, ...running },
    ]);
    expect(studioThreadPaneFocusAfter(rowsOf(tree), alone, "thread:review")).toBe("thread:main");
  });
});

const wordsOf = (threads: ReadonlyArray<FakeThread>, id: string) =>
  studioThreadOwnLine(nodeIn(threads, id))?.words ?? null;

describe("studioThreadOwnLine", () => {
  it("is about the thread alone, not what the ones inside it need", () => {
    const asking = tree.map((thread) =>
      thread.id === "review" ? { ...thread, activeRunStatus: null, ...asksPerson } : thread,
    );
    expect(wordsOf(asking, "review")).toBe("Needs an answer");
    expect(wordsOf(asking, "page")).toBe("Waiting for 1 thread");
    expect(wordsOf(tree, "review")).toBe("Working");
    expect(wordsOf(tree, "names")).toBeNull();
  });
});
