import { describe, expect, it } from "vitest";
import {
  emptyPickHistory,
  isHistoryStep,
  pickHistoryLimit,
  pickHistoryMaxCharacters,
  pickHistoryMaxTextLength,
  recalledPicks,
  rememberPicks,
} from "../src/renderer/lib/pickHistory.ts";

const grace = { userId: "u-grace", name: "Grace Hopper" };

describe("pickHistory", () => {
  it("recalls the picks a text had, the newest for a text held twice", () => {
    let history = emptyPickHistory("d1");
    history = rememberPicks(history, "d1", "Hi @Grace Hopper", [grace]);
    history = rememberPicks(history, "d1", "@Grace Hopper", [grace]);
    expect(recalledPicks(history, "d1", "Hi @Grace Hopper")).toEqual([grace]);
    expect(recalledPicks(history, "d1", "Hello")).toBeUndefined();
    history = rememberPicks(history, "d1", "Hi @Grace Hopper", [grace, grace]);
    expect(recalledPicks(history, "d1", "Hi @Grace Hopper")).toEqual([grace, grace]);
    expect(history.entries).toHaveLength(2);
  });

  it("keeps only texts with picks: a text with none forgets its entry", () => {
    let history = rememberPicks(emptyPickHistory("d1"), "d1", "Hi ", []);
    expect(history.entries).toHaveLength(0);
    history = rememberPicks(history, "d1", "Hi @Grace Hopper", [grace]);
    const same = rememberPicks(history, "d1", "Hi", []);
    expect(same).toBe(history);
    history = rememberPicks(history, "d1", "Hi @Grace Hopper", []);
    expect(recalledPicks(history, "d1", "Hi @Grace Hopper")).toBeUndefined();
    expect(history.entries).toHaveLength(0);
  });

  it("forgets another draft's texts", () => {
    const first = rememberPicks(emptyPickHistory("d1"), "d1", "Hi @Grace Hopper", [grace]);
    expect(recalledPicks(first, "d2", "Hi @Grace Hopper")).toBeUndefined();
    const second = rememberPicks(first, "d2", "Yo @Grace Hopper", [grace]);
    expect(second.entries).toHaveLength(1);
    expect(recalledPicks(second, "d1", "Hi @Grace Hopper")).toBeUndefined();
  });

  it("keeps at most its limit of texts", () => {
    let history = emptyPickHistory("d1");
    for (let index = 0; index <= pickHistoryLimit; index += 1) {
      history = rememberPicks(history, "d1", `text ${index}`, [grace]);
    }
    expect(history.entries).toHaveLength(pickHistoryLimit);
    expect(recalledPicks(history, "d1", "text 0")).toBeUndefined();
  });

  it("keeps no text too long, and no more characters than its bound in all", () => {
    const long = "a".repeat(pickHistoryMaxTextLength + 1);
    expect(rememberPicks(emptyPickHistory("d1"), "d1", long, [grace]).entries).toHaveLength(0);
    let history = emptyPickHistory("d1");
    const size = pickHistoryMaxTextLength;
    const count = Math.ceil(pickHistoryMaxCharacters / size) + 2;
    for (let index = 0; index < count; index += 1) {
      history = rememberPicks(history, "d1", `${index}`.padEnd(size, "x"), [grace]);
    }
    const total = history.entries.reduce((sum, entry) => sum + entry.text.length, 0);
    expect(total).toBeLessThanOrEqual(pickHistoryMaxCharacters);
    expect(history.entries.at(-1)?.text.startsWith(`${count - 1}`)).toBe(true);
    expect(recalledPicks(history, "d1", "0".padEnd(size, "x"))).toBeUndefined();
  });

  it("knows undo and redo from other input", () => {
    expect(isHistoryStep("historyUndo")).toBe(true);
    expect(isHistoryStep("historyRedo")).toBe(true);
    expect(isHistoryStep("insertText")).toBe(false);
    expect(isHistoryStep(undefined)).toBe(false);
  });
});
