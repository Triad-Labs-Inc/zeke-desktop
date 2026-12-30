import type { StudioBoardItem } from "@zeke/shared/studioBoards";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applySpaceBoardOps,
  isEmptySpaceBoardChange,
  readSpaceBoard,
  shownSpaceBoardChanges,
  type SpaceBoardCallMade,
  type SpaceBoardChanges,
  studioBoardItemMark,
  studioBoardText,
  takeBackSpaceBoardRun,
} from "../src/studioBoardAgents.ts";
import {
  deleteWhiteboardItems,
  moveWhiteboardItems,
  reorderWhiteboardItems,
  styleWhiteboardItems,
  whiteboardItemText,
  writeWhiteboardText,
} from "../src/whiteboardYjs.ts";
import { docUpdateClientIds } from "../src/studioDocEditors.ts";
import { emptyStudioBoardBody, studioBoardToYDoc } from "../src/whiteboardFile.ts";
import { whiteboardRootNames } from "../src/whiteboardYjsLayout.ts";

const sticky = (id: string, x: number, text = id): StudioBoardItem => ({
  id,
  type: "sticky",
  order: `a${id}`,
  box: [x, 0, 148, 148],
  color: "yellow",
  text,
});
const arrow: StudioBoardItem = {
  id: "ab",
  type: "arrow",
  order: "aa1",
  color: "ink",
  from: { itemId: "a", at: [74, 74] },
  to: { itemId: "b", at: [374, 74] },
};

/** Puts an item back where it was in the stack, as a person's own undo does. */
const putOrder = (ydoc: Y.Doc, id: string, order: string) => {
  const item = ydoc.getMap(whiteboardRootNames.items).get(id);
  if (item instanceof Y.Map) item.set("order", order);
};

/** A Space's board: the room's copy of it, and each person's own. */
const spaceBoard = (items: ReadonlyArray<StudioBoardItem>, title = "Plan") => {
  const room = studioBoardToYDoc({ ...emptyStudioBoardBody, items });
  const state = { title, update: Y.encodeStateAsUpdate(room) };
  const now = () => ({ title: state.title, update: Y.encodeStateAsUpdate(room) });
  const calls: Array<SpaceBoardCallMade> = [];
  /** The copies the agent wrote as. */
  const own = new Set<number>();
  const open = () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(room));
    return ydoc;
  };
  const sync = (...copies: ReadonlyArray<Y.Doc>) => {
    for (const ydoc of copies) Y.applyUpdate(room, Y.encodeStateAsUpdate(ydoc));
    for (const ydoc of copies) Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(room));
  };
  /** Jonah, who sees the board as it is, changes it; answers with whose copy did. */
  const jonah = (change: (mine: Y.Doc) => void) => {
    const mine = open();
    change(mine);
    sync(mine);
    return mine.clientID;
  };
  const allChanges = () => calls.map((call) => call.changes);
  const agent = (boardOps: ReadonlyArray<unknown>, next?: string) => {
    const { items: there } = readSpaceBoard(now().update);
    const answer = applySpaceBoardOps(
      now(),
      { boardOps, title: next },
      {
        title: state.title,
        items: new Map(there.map((each) => [each.id, studioBoardItemMark(each)])),
      },
    );
    if (!answer.ok) throw new Error(JSON.stringify(answer.problems));
    if (answer.change !== null) {
      Y.applyUpdate(room, answer.change);
      for (const client of docUpdateClientIds(answer.change)) own.add(client);
    }
    state.title = answer.changes.title?.after ?? state.title;
    // As the room and Postgres keep it.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what was just written
    const changes = JSON.parse(JSON.stringify(answer.changes)) as SpaceBoardChanges;
    calls.push({ changes, stateVector: Y.decodeStateVector(answer.stateVector) });
    return answer.changes;
  };
  const takeBack = (made: ReadonlyArray<SpaceBoardCallMade> = calls) => {
    const back = takeBackSpaceBoardRun(now(), made, { own, undone: new Set() });
    return {
      ...back,
      put: () => {
        if (back.change !== null) Y.applyUpdate(room, back.change);
        state.title = back.title;
      },
    };
  };
  return {
    state,
    now,
    open,
    sync,
    jonah,
    agent,
    takeBack,
    calls,
    changes: allChanges,
    at: (id: string) => readSpaceBoard(now().update).items.find((each) => each.id === id),
    ids: () => readSpaceBoard(now().update).items.map(({ id }) => id),
  };
};

describe("an agent's operations on a Space's board", () => {
  it("come out as a small update that merges with what others do at once", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300)]);
    const jonah = board.open();
    // Neither has the other's change yet.
    writeWhiteboardText(whiteboardItemText(jonah, "a")!, "a, by Jonah");
    moveWhiteboardItems(jonah, ["b"], 0, 500);
    const { ids, written } = board.agent([
      { op: "add_sticky", id: "n", text: "new" },
      { op: "set_color", items: ["a"], color: "pink" },
    ]);
    board.sync(jonah);
    expect(board.at("a")).toMatchObject({ text: "a, by Jonah", color: "pink" });
    expect(board.at("b")).toMatchObject({ box: [300, 500, 148, 148] });
    expect(board.at(ids["n"]!)).toMatchObject({ text: "new" });
    expect(written.map(({ id }) => id).toSorted()).toEqual(["a", ids["n"]!].toSorted());
  });

  it("answer with marks the agent goes on with, only of what it had read", () => {
    const board = spaceBoard([
      { id: "f", type: "frame", order: "a0", box: [0, 0, 400, 400], color: "white", text: "" },
      sticky("a", 100),
    ]);
    const { items } = readSpaceBoard(board.now().update);
    const seen = {
      title: null,
      items: new Map(
        items.flatMap((each) => (each.id === "f" ? [["f", studioBoardItemMark(each)]] : [])),
      ),
    };
    // It takes along a sticky the agent never read.
    const boardOps = [{ op: "move", items: ["f"], by: [1_000, 0] }];
    const answer = applySpaceBoardOps(board.now(), { boardOps }, seen);
    if (!answer.ok) throw new Error("refused");
    expect(answer.changes.board.items.map(({ id }) => id).toSorted()).toEqual(["a", "f"]);
    expect(answer.changes.written.map(({ id }) => id)).toEqual(["f"]);
  });

  it("are refused with who is not as it was read, and told apart from what it never read", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300)]);
    const seen = { title: "Old", items: new Map([["a", "another mark"]]) };
    const refused = applySpaceBoardOps(
      board.now(),
      {
        boardOps: [
          { op: "set_color", items: ["a", "b"], color: "pink" },
          { op: "delete", items: ["b"] },
        ],
        title: "Mine",
      },
      seen,
    );
    if (refused.ok) throw new Error("done");
    expect(
      refused.problems.map(({ index, code, changedIds }) => [index, code, changedIds]),
    ).toEqual([
      [null, "version_conflict", undefined],
      [0, "version_conflict", ["a"]],
      [1, "version_conflict", undefined],
    ]);
    expect(refused.problems[0]?.message).toContain("Read the whiteboard again");
    // What others wrote on it since comes only from a read, and so does its title.
    expect(JSON.stringify(refused)).not.toMatch(/Plan|Now:/);
  });

  it("say which items they had read are gone, and none they never had", () => {
    const board = spaceBoard([sticky("a", 0)]);
    const seen = { title: null, items: new Map([["gone", "a mark"]]) };
    const refused = applySpaceBoardOps(
      board.now(),
      {
        boardOps: [
          { op: "delete", items: ["gone"] },
          { op: "delete", items: ["a"] },
        ],
      },
      seen,
    );
    if (refused.ok) throw new Error("done");
    expect(refused.problems.map(({ code, changedIds }) => [code, changedIds])).toEqual([
      ["version_conflict", ["gone"]],
      ["version_conflict", undefined],
    ]);
  });

  it.each(["", " ", "x".repeat(201), "a\u0000b"])("refuse the title %j", (title) => {
    const board = spaceBoard([]);
    const seen = { title: "Plan", items: new Map<string, string>() };
    const answer = applySpaceBoardOps(board.now(), { boardOps: [], title }, seen);
    expect(answer).toMatchObject({ ok: false, problems: [{ code: "invalid_payload" }] });
  });

  it("change a board without a title, and leave it without one", () => {
    const board = spaceBoard([sticky("a", 0)], "");
    const { title } = board.agent([{ op: "set_text", item: "a", text: "agent" }]);
    expect(title).toBeNull();
    expect(board.at("a")).toMatchObject({ text: "agent" });
    board.agent([], "Ideas");
    expect(board.takeBack()).toMatchObject({ title: "", renaming: "restored", restored: 1 });
  });

  it("say when they left all as it was", () => {
    const board = spaceBoard([sticky("a", 0)]);
    const same = board.agent([{ op: "set_text", item: "a", text: "a" }], "Plan");
    expect(isEmptySpaceBoardChange(same)).toBe(true);
    expect(isEmptySpaceBoardChange(board.agent([], "Other"))).toBe(false);
  });
});

describe("a card on a Space's board", () => {
  const docId = "0b0c1f8e-6d0a-4c1e-9f57-0d7a2f1c9b10";
  const secret = "The salaries of everyone";
  const card: StudioBoardItem = {
    id: "c",
    type: "card",
    order: "ac",
    box: [0, 0, 320, 200],
    target: { kind: "doc", docId },
    // Never there but by a broken or hostile app.
    frozen: {
      version: 1,
      copiedAt: "2026-12-01T00:00:00.000Z",
      title: secret,
      place: secret,
      body: { kind: "text", text: secret },
    },
  };

  it("is told by the ids of what it shows, never by what that says", () => {
    const board = spaceBoard([card]);
    const body = readSpaceBoard(board.now().update);
    for (const request of [{ title: "Plan" }, { title: "Plan", itemIds: ["c"] }]) {
      const { text } = studioBoardText(body, { ...request, isInSpace: true });
      expect(text).toContain(`shows a doc: docId "${docId}"`);
      expect(text).not.toContain(secret);
    }
    const refused = applySpaceBoardOps(
      board.now(),
      { boardOps: [{ op: "move", items: ["c"], by: [9, 9] }] },
      { title: null, items: new Map([["c", "another mark"]]) },
    );
    expect(JSON.stringify(refused)).toContain('"c"');
    expect(JSON.stringify(refused)).not.toContain(secret);
  });

  it("is never made or written by an agent, only moved and deleted", () => {
    const board = spaceBoard([card]);
    const ops = [
      { op: "add_card", target: { kind: "doc", docId } },
      { op: "add_sticky", text: "x", target: { kind: "doc", docId } },
      { op: "add_sticky", text: "x", frozen: card["frozen"] },
      { op: "set_text", item: "c", text: "Approved" },
    ];
    for (const op of ops) expect(() => board.agent([op])).toThrow(/invalid_payload/);
    board.agent([{ op: "move", items: ["c"], by: [9, 9] }]);
    board.agent([{ op: "delete", items: ["c"] }]);
    expect(board.at("c")).toBeUndefined();
    board.takeBack().put();
    expect(board.at("c")).toEqual(card);
  });
});

describe("what a run changed on a Space's board", () => {
  it("is counted over all its calls, and marked where it is", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300), sticky("c", 600), arrow]);
    const { ids } = board.agent([
      { op: "add_sticky", id: "n", text: "new", at: [0, 600] },
      { op: "delete", items: ["b"] },
    ]);
    board.agent([{ op: "set_text", item: ids["n"], text: "newer" }], "Final");
    board.agent([{ op: "move", items: ["a"], by: [0, 40] }]);
    board.agent([{ op: "set_text", item: "c", text: "reworded" }]);
    const { summary, marks } = shownSpaceBoardChanges(board.changes());
    // The arrow only let go of what was deleted, which is part of that.
    expect(summary).toEqual({
      kind: "whiteboard",
      added: { sticky: 1 },
      moved: { sticky: 1 },
      changed: { sticky: 1 },
      deleted: { sticky: 1 },
      renamed: true,
    });
    expect(new Map(marks.map(({ id, kind }) => [id, kind]))).toEqual(
      new Map([
        [ids["n"], "added"],
        ["a", "moved"],
        ["c", "changed"],
      ]),
    );
  });

  it("counts an arrow the run put elsewhere", () => {
    const loose = {
      ...arrow,
      from: { itemId: null, at: [0, 500] },
      to: { itemId: null, at: [90, 500] },
    };
    const board = spaceBoard([loose]);
    board.agent([{ op: "move", items: ["ab"], by: [0, 40] }]);
    expect(shownSpaceBoardChanges(board.changes()).summary.moved).toEqual({ arrow: 1 });
    expect(board.takeBack().restored).toBe(1);
  });
});

describe("taking back a run on a Space's board", () => {
  it("puts all back when nobody changed anything since", () => {
    const before = [sticky("a", 0), sticky("b", 300), arrow];
    const board = spaceBoard(before);
    const { ids } = board.agent([
      { op: "add_sticky", id: "n", text: "new" },
      { op: "delete", items: ["b"] },
    ]);
    board.agent([{ op: "set_text", item: "a", text: "reworded" }], "Final");
    board.agent([{ op: "set_text", item: ids["n"], text: "newer" }]);
    const back = board.takeBack();
    expect(back).toMatchObject({
      restored: 2,
      removed: 1,
      kept: [],
      gone: 0,
      renaming: "restored",
    });
    back.put();
    expect(readSpaceBoard(board.now().update).items).toEqual(
      before.toSorted((x, y) => (x.id < y.id ? -1 : 1)),
    );
    expect(board.state.title).toBe("Plan");
  });

  it("keeps an item whole that someone changed where the run had, and says whose copy did", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300)]);
    board.agent([
      { op: "set_text", item: "a", text: "agent" },
      { op: "set_color", items: ["a"], color: "pink" },
      { op: "set_text", item: "b", text: "agent" },
    ]);
    const jonah = board.open();
    writeWhiteboardText(whiteboardItemText(jonah, "a")!, "agent and Jonah");
    // Where the run had changed nothing.
    moveWhiteboardItems(jonah, ["b"], 0, 500);
    board.sync(jonah);
    const back = board.takeBack();
    expect(back.kept).toEqual([{ id: "a", kind: "changed", editors: [new Set([jonah.clientID])] }]);
    back.put();
    expect(board.at("a")).toMatchObject({ text: "agent and Jonah", color: "pink" });
    expect(board.at("b")).toMatchObject({ text: "b", box: [300, 500, 148, 148] });
  });

  it("never takes back a value a teammate put back to one the run had on the way", () => {
    const board = spaceBoard([sticky("s", 0, "A"), sticky("t", 300, "A")]);
    for (const text of ["B", "C"]) {
      board.agent([
        { op: "set_text", item: "s", text },
        { op: "set_text", item: "t", text },
        { op: "set_color", items: ["t"], color: text === "B" ? "pink" : "blue" },
      ]);
    }
    const jonah = board.open();
    writeWhiteboardText(whiteboardItemText(jonah, "s")!, "B");
    styleWhiteboardItems(jonah, ["t"], { color: "pink" });
    board.sync(jonah);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 0, change: null });
    const byJonah = [new Set([jonah.clientID])];
    expect(back.kept.map(({ id, editors }) => [id, editors])).toEqual([
      ["s", byJonah],
      ["t", byJonah],
    ]);
    back.put();
    expect(board.at("s")).toMatchObject({ text: "B" });
    expect(board.at("t")).toMatchObject({ text: "C", color: "pink" });
  });

  it("never takes back a title a teammate put back to one the run had on the way", () => {
    const board = spaceBoard([]);
    board.agent([], "Draft");
    board.agent([], "Final");
    board.state.title = "Draft";
    expect(board.takeBack()).toMatchObject({ title: "Draft", renaming: "kept", change: null });
    board.state.title = "Final";
    expect(board.takeBack()).toMatchObject({ title: "Plan", renaming: "restored" });
  });

  it("goes back to a teammate's words between two calls, not to those before them", () => {
    const board = spaceBoard([sticky("s", 0, "A")]);
    board.agent([{ op: "set_text", item: "s", text: "B" }]);
    const jonah = board.open();
    writeWhiteboardText(whiteboardItemText(jonah, "s")!, "Jonah");
    board.sync(jonah);
    board.agent([{ op: "set_text", item: "s", text: "C" }]);
    board.takeBack().put();
    expect(board.at("s")).toMatchObject({ text: "Jonah" });
  });

  it("brings back an item the run deleted after a teammate changed it, with their words", () => {
    const board = spaceBoard([sticky("a", 0)]);
    board.agent([
      { op: "set_text", item: "a", text: "agent" },
      { op: "set_color", items: ["a"], color: "pink" },
    ]);
    board.jonah((mine) => writeWhiteboardText(whiteboardItemText(mine, "a")!, "Jonah"));
    board.agent([{ op: "delete", items: ["a"] }]);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 1, removed: 0, kept: [], gone: 0 });
    back.put();
    expect(board.at("a")).toMatchObject({ text: "Jonah", color: "yellow" });
  });

  it("brings back an added item the same way", () => {
    const board = spaceBoard([]);
    const id = board.agent([{ op: "add_sticky", id: "n", text: "agent" }]).ids["n"]!;
    board.jonah((mine) => writeWhiteboardText(whiteboardItemText(mine, id)!, "Jonah"));
    board.agent([{ op: "delete", items: [id] }]);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 1, removed: 0, kept: [], gone: 0 });
    back.put();
    expect(board.at(id)).toMatchObject({ text: "Jonah" });
  });

  it("puts the words back when a teammate only stacked the item elsewhere", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300), sticky("c", 600)]);
    board.agent([
      { op: "set_text", item: "b", text: "agent" },
      { op: "reorder", items: ["b"], to: "front" },
    ]);
    board.jonah((mine) => reorderWhiteboardItems(mine, ["b"], "back"));
    const { order } = board.at("b")!;
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 1, kept: [] });
    back.put();
    expect(board.at("b")).toMatchObject({ text: "b", order });
  });

  it("holds an item for its words alone when a teammate also stacked it elsewhere", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300), sticky("c", 600)]);
    board.agent([
      { op: "set_text", item: "b", text: "agent" },
      { op: "reorder", items: ["b"], to: "front" },
    ]);
    const jonah = board.jonah((mine) => {
      reorderWhiteboardItems(mine, ["b"], "back");
      writeWhiteboardText(whiteboardItemText(mine, "b")!, "Jonah");
    });
    const { kept } = board.takeBack();
    expect(kept).toEqual([{ id: "b", kind: "changed", editors: [new Set([jonah])] }]);
  });

  it("keeps the place a teammate gave an item the run had only stacked elsewhere", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300), sticky("c", 600)]);
    board.agent([{ op: "reorder", items: ["b"], to: "front" }]);
    const jonah = board.jonah((mine) => reorderWhiteboardItems(mine, ["b"], "back"));
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 0, change: null });
    expect(back.kept.map(({ id, editors }) => [id, editors])).toEqual([["b", [new Set([jonah])]]]);
  });

  it("keeps an added item whole that a teammate changed before the run did again", () => {
    const board = spaceBoard([]);
    const id = board.agent([{ op: "add_sticky", id: "n", text: "agent" }]).ids["n"]!;
    const jonah = board.jonah((mine) => {
      writeWhiteboardText(whiteboardItemText(mine, id)!, "Jonah");
      styleWhiteboardItems(mine, [id], { color: "green" });
    });
    board.agent([
      { op: "set_text", item: id, text: "agent again" },
      { op: "set_color", items: [id], color: "pink" },
    ]);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 0, removed: 0, change: null });
    // Each value names Jonah, though the run wrote over it.
    const byJonah = new Set([jonah]);
    expect(back.kept.map(({ editors }) => editors)).toEqual([[byJonah, byJonah]]);
    back.put();
    expect(board.at(id)).toMatchObject({ text: "agent again", color: "pink" });
  });

  it("keeps what a teammate changed and then put back as the agent had it", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300), sticky("c", 600)]);
    const { ids } = board.agent([
      { op: "set_text", item: "a", text: "agent" },
      { op: "set_color", items: ["b"], color: "pink" },
      { op: "set_text", item: "c", text: "agent" },
      { op: "add_sticky", id: "n", text: "agent" },
    ]);
    const id = ids["n"]!;
    const items = () => readSpaceBoard(board.now().update).items;
    const left = items();
    const jonah = board.jonah((mine) => {
      for (const text of ["Jonah", "agent"]) {
        for (const each of ["a", id]) writeWhiteboardText(whiteboardItemText(mine, each)!, text);
      }
      for (const color of ["green", "pink"] as const) styleWhiteboardItems(mine, ["b"], { color });
    });
    expect(items()).toEqual(left);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 1, removed: 0, gone: 0 });
    const byJonah = [new Set([jonah])];
    expect(new Map(back.kept.map(({ id: kept, editors }) => [kept, editors]))).toEqual(
      new Map([
        ["a", byJonah],
        ["b", byJonah],
        [id, byJonah],
      ]),
    );
    back.put();
    expect(items()).toEqual(left.map((each) => (each.id === "c" ? { ...each, text: "c" } : each)));
  });

  it("keeps it also when the run went on from there", () => {
    const board = spaceBoard([sticky("a", 0)]);
    board.agent([{ op: "set_text", item: "a", text: "agent" }]);
    const jonah = board.jonah((mine) => {
      const text = whiteboardItemText(mine, "a")!;
      for (const next of ["Jonah", "agent"]) writeWhiteboardText(text, next);
    });
    board.agent([{ op: "set_text", item: "a", text: "agent again" }]);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 0, change: null });
    expect(back.kept.map(({ editors }) => editors)).toEqual([[new Set([jonah])]]);
  });

  it("takes back an item a teammate only stacked elsewhere and back, and leaves its place", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300), sticky("c", 600)]);
    const { ids } = board.agent([
      { op: "set_text", item: "b", text: "agent" },
      { op: "reorder", items: ["b"], to: "front" },
      { op: "add_sticky", id: "n", text: "new" },
    ]);
    const { order } = board.at("b")!;
    board.jonah((mine) => {
      reorderWhiteboardItems(mine, ["b", ids["n"]!], "back");
      putOrder(mine, "b", String(order));
    });
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 1, removed: 1, kept: [] });
    back.put();
    expect(board.at("b")).toMatchObject({ text: "b", order });
  });

  it("goes by what is there for a call nobody has the state after any more", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300)]);
    for (const item of ["a", "b"]) board.agent([{ op: "set_text", item, text: "agent" }]);
    board.jonah((mine) => writeWhiteboardText(whiteboardItemText(mine, "b")!, "Jonah"));
    const back = board.takeBack(board.calls.map((call) => ({ ...call, stateVector: null })));
    expect(back).toMatchObject({ restored: 1, kept: [{ id: "b", editors: [null] }] });
  });

  it("counts nothing for an item that is as before the run already", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300)]);
    board.agent([
      { op: "set_text", item: "a", text: "agent" },
      { op: "set_text", item: "b", text: "agent" },
    ]);
    board.jonah((mine) => writeWhiteboardText(whiteboardItemText(mine, "a")!, "a"));
    expect(board.takeBack()).toMatchObject({ restored: 1, removed: 0, kept: [], gone: 0 });
  });

  it("says nothing of an added item someone deleted, and counts a changed one as gone", () => {
    const board = spaceBoard([sticky("a", 0)]);
    const { ids } = board.agent([
      { op: "add_sticky", id: "n", text: "new" },
      { op: "set_text", item: "a", text: "agent" },
    ]);
    const jonah = board.open();
    deleteWhiteboardItems(jonah, ["a", ids["n"]!]);
    board.sync(jonah);
    const back = board.takeBack();
    expect(back).toMatchObject({ restored: 0, removed: 0, kept: [], gone: 1, change: null });
    back.put();
    expect(board.ids()).toEqual([]);
  });

  it("merges with what someone does at the very same time", () => {
    const board = spaceBoard([sticky("a", 0), sticky("b", 300)]);
    const { ids } = board.agent([
      { op: "add_sticky", id: "n", text: "new" },
      { op: "set_color", items: ["a", "b"], color: "pink" },
    ]);
    const jonah = board.open();
    writeWhiteboardText(whiteboardItemText(jonah, "a")!, "a, by Jonah");
    board.takeBack().put();
    board.sync(jonah);
    expect(board.at("a")).toMatchObject({ text: "a, by Jonah", color: "yellow" });
    expect(board.at("b")).toMatchObject({ color: "yellow" });
    expect(board.at(ids["n"]!)).toBeUndefined();
    expect(readSpaceBoard(Y.encodeStateAsUpdate(jonah))).toEqual(
      readSpaceBoard(board.now().update),
    );
  });

  it("is of a large board in good time", () => {
    const many = Array.from({ length: 5_000 }, (_, n) => sticky(`s${n}`, n * 200));
    const board = spaceBoard(many);
    const start = performance.now();
    board.agent([{ op: "delete", items: many.slice(0, 1_500).map(({ id }) => id) }]);
    const back = board.takeBack();
    expect(back.restored).toBe(1_500);
    back.put();
    expect(board.ids()).toHaveLength(5_000);
    expect(performance.now() - start).toBeLessThan(8_000);
  });
});
