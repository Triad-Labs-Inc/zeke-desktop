import { describe, expect, it } from "vitest";
import {
  emptyPickHistory,
  isHistoryStep,
  pickHistoryLimit,
  recalledPicks,
  rememberPicks,
} from "../src/renderer/lib/pickHistory.ts";

const grace = { userId: "u-grace", name: "Grace Hopper" };

describe("pickHistory", () => {
  it("recalls the picks a text had, the newest for a text held twice", () => {
    let history = emptyPickHistory("d1");
    history = rememberPicks(history, "d1", "Hi @Grace Hopper", [grace]);
    history = rememberPicks(history, "d1", "Hi ", []);
    expect(recalledPicks(history, "d1", "Hi @Grace Hopper")).toEqual([grace]);
    expect(recalledPicks(history, "d1", "Hi ")).toEqual([]);
    expect(recalledPicks(history, "d1", "Hello")).toBeUndefined();
    history = rememberPicks(history, "d1", "Hi @Grace Hopper", []);
    expect(recalledPicks(history, "d1", "Hi @Grace Hopper")).toEqual([]);
    expect(history.entries).toHaveLength(2);
  });

  it("forgets another draft's texts", () => {
    const first = rememberPicks(emptyPickHistory("d1"), "d1", "Hi @Grace Hopper", [grace]);
    expect(recalledPicks(first, "d2", "Hi @Grace Hopper")).toBeUndefined();
    const second = rememberPicks(first, "d2", "Yo", []);
    expect(second.entries).toHaveLength(1);
    expect(recalledPicks(second, "d1", "Hi @Grace Hopper")).toBeUndefined();
  });

  it("keeps at most its limit of texts", () => {
    let history = emptyPickHistory("d1");
    for (let index = 0; index <= pickHistoryLimit; index += 1) {
      history = rememberPicks(history, "d1", `text ${index}`, []);
    }
    expect(history.entries).toHaveLength(pickHistoryLimit);
    expect(recalledPicks(history, "d1", "text 0")).toBeUndefined();
  });

  it("knows undo and redo from other input", () => {
    expect(isHistoryStep("historyUndo")).toBe(true);
    expect(isHistoryStep("historyRedo")).toBe(true);
    expect(isHistoryStep("insertText")).toBe(false);
    expect(isHistoryStep(undefined)).toBe(false);
  });
});
