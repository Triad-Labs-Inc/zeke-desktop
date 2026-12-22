import { studioBoardRunWords } from "@zeke/shared/studioBoardRuns";
import type { StudioBoardBody, StudioBoardItem } from "@zeke/shared/studioBoards";
import { describe, expect, it } from "vitest";
import {
  applyStudioBoardOps,
  emptyStudioBoardRunChanges,
  mergeStudioBoardRunChanges,
  readStudioBoardRunChanges,
  type StudioBoardRunChanges,
  studioBoardItemMark,
  studioBoardRunChangesBetween,
  summarizeStudioBoardRunChanges,
  takeBackStudioBoardRunChanges,
} from "../src/studioBoardAgents.ts";
import { emptyStudioBoardBody } from "../src/whiteboardFile.ts";

const asset = { assetId: "pic", libraryFileId: "file" };
const item = (id: string, fields: Record<string, unknown>): StudioBoardItem => ({
  id,
  order: `a${id}`,
  ...fields,
});
const sticky = (id: string, x: number, text = id) =>
  item(id, { type: "sticky", box: [x, 0, 148, 148], color: "yellow", text });
const boardOf = (...items: ReadonlyArray<StudioBoardItem>) => ({
  title: "Board",
  assets: [asset],
  body: { ...emptyStudioBoardBody, items: items.toSorted((a, b) => (a.id < b.id ? -1 : 1)) },
});
type State = ReturnType<typeof boardOf>;

const withBody = (state: State, body: StudioBoardBody): State => ({
  ...state,
  assets: body.items.some((each) => each["assetId"] === "pic") ? [asset] : [],
  body: { ...emptyStudioBoardBody, items: [...body.items] },
});
/** An agent that has read the board as it is. */
const agent = (state: State, ops: ReadonlyArray<unknown>, record?: StudioBoardRunChanges) => {
  const seen = new Map(state.body.items.map((each) => [each.id, studioBoardItemMark(each)]));
  const answer = applyStudioBoardOps(state.body, ops, seen);
  if (!answer.ok) throw new Error(JSON.stringify(answer.problems));
  const next = withBody(state, answer.body);
  const changes = studioBoardRunChangesBetween(state, next);
  return {
    state: next,
    ids: answer.ids,
    record: mergeStudioBoardRunChanges(record ?? emptyStudioBoardRunChanges, changes),
  };
};
const person = (state: State, id: string, fields: Record<string, unknown> | null): State =>
  withBody(state, {
    ...state.body,
    items: state.body.items.flatMap((each) =>
      each.id !== id ? [each] : fields === null ? [] : [{ ...each, ...fields }],
    ),
  });

const start = boardOf(
  sticky("a", 0),
  sticky("b", 200),
  sticky("c", 400),
  item("ar", {
    type: "arrow",
    color: "ink",
    from: { itemId: "a", at: [0, 0] },
    to: { itemId: "b", at: [9, 9] },
  }),
  item("p", { type: "picture", box: [900, 0, 50, 50], assetId: "pic" }),
  { ...sticky("odd", 600), later: { $map: {} } },
);
const stickyA = ({ body }: { readonly body: StudioBoardBody }) =>
  body.items.find(({ id }) => id === "a");
const everything = [
  { op: "add_frame", id: "g", title: "Group", at: [0, 1000], items: ["a", "b"] },
  { op: "add_sticky", id: "n", text: "new" },
  { op: "set_text", item: "c", text: "reworded" },
  { op: "delete", items: ["p"] },
];

describe("taking back what a run changed", () => {
  it("puts back everything when nobody did anything since, over several patches", () => {
    const first = agent(start, everything);
    const second = agent(
      first.state,
      [
        { op: "delete", items: ["a", first.ids["n"]] },
        { op: "move", items: ["b"], by: [5, 5] },
        { op: "set_color", items: ["odd", "c"], color: "pink" },
      ],
      first.record,
    );
    const back = takeBackStudioBoardRunChanges(second.state, second.record);
    expect(back.kept).toBe(0);
    expect(back.state).toEqual(start);
  });

  it("says in plain words what it did", () => {
    const { record } = agent(start, everything);
    expect(studioBoardRunWords(summarizeStudioBoardRunChanges(record))).toBe(
      "added 1 group and 1 sticky, moved 2 stickies, changed 1 sticky and deleted 1 picture",
    );
    const { record: many } = agent(start, [
      { op: "add_sticky", text: "x" },
      { op: "add_text", text: "x" },
      { op: "add_shape" },
    ]);
    expect(studioBoardRunWords(summarizeStudioBoardRunChanges(many))).toBe("added 3 items");
    expect(studioBoardRunWords(summarizeStudioBoardRunChanges(emptyStudioBoardRunChanges))).toBe(
      "",
    );
  });

  it("keeps what a person changed since, field by field, and counts it", () => {
    const { state, record, ids } = agent(start, everything);
    let now = person(state, ids["n"]!, { text: "new, and mine" });
    now = person(now, "c", { box: [5, 5, 148, 148] });
    now = person(now, "b", { box: [7, 7, 148, 148] });
    const back = takeBackStudioBoardRunChanges(now, record);
    const at = (id: string) => back.state.body.items.find((each) => each.id === id);
    // Theirs since: the sticky they wrote on, and where they put b.
    expect(at(ids["n"]!)).toMatchObject({ text: "new, and mine" });
    expect(at("b")).toMatchObject({ box: [7, 7, 148, 148] });
    expect(back.kept).toBe(2);
    // Moving c does not keep the agent's words on it.
    expect(at("c")).toMatchObject({ box: [5, 5, 148, 148], text: "c" });
    expect(at("a")).toEqual(start.body.items.find(({ id }) => id === "a"));
    expect(at(ids["g"]!)).toBeUndefined();
    expect(at("p")).toBeDefined();
    expect(back.state.assets).toEqual([asset]);
  });

  it("leaves deleted what a person deleted since", () => {
    const { state, record, ids } = agent(start, everything);
    const back = takeBackStudioBoardRunChanges(
      person(person(state, "c", null), ids["n"]!, null),
      record,
    );
    expect(back.kept).toBe(0);
    expect(back.state.body.items.some(({ id }) => id === "c" || id === ids["n"])).toBe(false);
  });

  it("goes back to a person's own value, not to one before it, when the agent wrote over it", () => {
    const first = agent(start, [{ op: "set_text", item: "c", text: "agent 1" }]);
    const typed = person(first.state, "c", { text: "person" });
    const second = agent(typed, [{ op: "set_text", item: "c", text: "agent 2" }], first.record);
    const back = takeBackStudioBoardRunChanges(second.state, second.record);
    expect(back.state.body.items.find(({ id }) => id === "c")).toMatchObject({ text: "person" });
  });

  it("keeps a person's words on a sticky the run added and moved again after", () => {
    const first = agent(start, [{ op: "add_sticky", id: "n", text: "agent" }]);
    const id = first.ids["n"]!;
    const typed = person(first.state, id, { text: "person" });
    const second = agent(typed, [{ op: "move", items: [id], by: [9, 9] }], first.record);
    const back = takeBackStudioBoardRunChanges(second.state, second.record);
    expect(back.state.body.items.find((each) => each.id === id)).toMatchObject({ text: "person" });
    expect(back.kept).toBe(1);
  });

  it("frees an arrow a person drew to what the run added", () => {
    const { state, record, ids } = agent(start, [{ op: "add_sticky", id: "n", text: "n" }]);
    const arrow = item("mine", {
      type: "arrow",
      color: "ink",
      from: { itemId: "a", at: [0, 0] },
      to: { itemId: ids["n"], at: [0, 0] },
    });
    const now = withBody(state, { ...state.body, items: [...state.body.items, arrow] });
    const back = takeBackStudioBoardRunChanges(now, record);
    const left = back.state.body.items.find(({ id }) => id === "mine");
    expect(left!["to"]).not.toHaveProperty("itemId");
    expect(left!["from"]).toMatchObject({ itemId: "a" });
  });

  it("takes back one of two runs, in either order, and leaves the other's work", () => {
    const one = agent(start, [
      { op: "add_sticky", id: "one", text: "1" },
      { op: "set_text", item: "a", text: "one" },
    ]);
    const two = agent(one.state, [
      { op: "add_sticky", id: "two", text: "2" },
      { op: "set_color", items: ["a"], color: "blue" },
      { op: "set_text", item: "b", text: "two" },
    ]);
    const withoutOne = takeBackStudioBoardRunChanges(two.state, one.record);
    expect(withoutOne.kept).toBe(0);
    expect(stickyA(withoutOne.state)).toMatchObject({ text: "a", color: "blue" });
    const withoutTwo = takeBackStudioBoardRunChanges(two.state, two.record);
    expect(withoutTwo.state).toEqual(one.state);
    expect(takeBackStudioBoardRunChanges(withoutOne.state, two.record).state).toEqual(start);
    expect(takeBackStudioBoardRunChanges(withoutTwo.state, one.record).state).toEqual(start);
  });

  it("does nothing for a change that never reached the file, or is taken back already", () => {
    const { state, record } = agent(start, everything);
    expect(takeBackStudioBoardRunChanges(start, record)).toEqual({ state: start, kept: 0 });
    const back = takeBackStudioBoardRunChanges(state, record);
    expect(takeBackStudioBoardRunChanges(back.state, record)).toEqual(back);
  });

  it("brings back a name, unless a person gave another", () => {
    const renamed = { ...start, title: "Sorted" };
    const record = studioBoardRunChangesBetween(start, renamed);
    expect(summarizeStudioBoardRunChanges(record).renamed).toBe(true);
    expect(takeBackStudioBoardRunChanges(renamed, record).state.title).toBe("Board");
    const mine = takeBackStudioBoardRunChanges({ ...renamed, title: "Mine" }, record);
    expect([mine.state.title, mine.kept]).toEqual(["Mine", 1]);
  });

  it("reads its own record back, and no other", () => {
    const { record } = agent(start, everything);
    expect(readStudioBoardRunChanges(JSON.parse(JSON.stringify(record)))).toEqual(record);
    for (const bad of [
      null,
      [],
      { version: 2 },
      { ...record, items: [{ id: "__proto__" }] },
      { ...record, assets: [1] },
    ]) {
      expect(readStudioBoardRunChanges(bad)).toBeNull();
    }
  });
});
