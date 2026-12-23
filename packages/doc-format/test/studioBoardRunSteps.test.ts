import type { StudioBoardBody, StudioBoardItem } from "@zeke/shared/studioBoards";
import { describe, expect, it } from "vitest";
import {
  emptyStudioBoardRunChanges,
  mergeStudioBoardRunChanges,
  type StudioBoardRunChanges,
  studioBoardRunChangesBeside,
  studioBoardRunChangesBetween,
  summarizeStudioBoardRunChanges,
  takeBackStudioBoardRunChanges,
} from "../src/studioBoardAgents.ts";
import {
  checkStudioBoardBody,
  emptyStudioBoardBody,
  studioBoardFromYDoc,
  studioBoardToYDoc,
  whiteboardFromStudioBoard,
} from "../src/whiteboardFile.ts";
import { deleteWhiteboardItems } from "../src/whiteboardYjs.ts";

/**
 * Discard with others at work in between, in every order: it never removes,
 * alters or revives what the person or another run did, never leaves an
 * item that does not read, and takes back all else of its run.
 */

type Fields = Record<string, unknown>;
const person = "person";

/** A board with the runs at work on it, kept as main keeps them. */
class Desk {
  title = "Board";
  body: StudioBoardBody;
  readonly records = new Map<string, StudioBoardRunChanges>();

  constructor(items: ReadonlyArray<StudioBoardItem>) {
    this.body = { ...emptyStudioBoardBody, items };
  }
  fields(id: string): Fields | null {
    const item = this.body.items.find((each) => each.id === id);
    if (item === undefined) return null;
    const { id: _id, ...fields } = item;
    return fields;
  }
  #commit(who: string, next: { title: string; body: StudioBoardBody }, isTakingBack = false) {
    const by = studioBoardRunChangesBetween(
      { title: this.title, body: this.body, assets: [] },
      { ...next, assets: [] },
    );
    const theirs =
      who === person
        ? null
        : isTakingBack
          ? emptyStudioBoardRunChanges
          : mergeStudioBoardRunChanges(this.records.get(who) ?? emptyStudioBoardRunChanges, by);
    for (const [runId, record] of this.records) {
      if (runId !== who) this.records.set(runId, studioBoardRunChangesBeside(record, by, theirs));
    }
    if (theirs !== null && !isTakingBack) this.records.set(who, theirs);
    this.title = next.title;
    this.body = next.body;
  }
  rename(who: string, title: string) {
    this.#commit(who, { title, body: this.body });
  }
  put(who: string, id: string, fields: Fields) {
    const others = this.body.items.filter((each) => each.id !== id);
    const items = [...others, { ...fields, id }].toSorted((a, b) => (a.id < b.id ? -1 : 1));
    this.#commit(who, { title: this.title, body: { ...this.body, items } });
  }
  set(who: string, id: string, fields: Fields) {
    this.put(who, id, { ...this.fields(id), ...fields });
  }
  delete(who: string, ...ids: ReadonlyArray<string>) {
    this.save(who, {}, ids);
  }
  /** Several items at once: what the window holds back for a moment is one save. */
  save(who: string, changed: Readonly<Record<string, Fields>>, deleted: ReadonlyArray<string>) {
    const others = this.body.items.filter(({ id }) => changed[id] === undefined);
    const items = Object.entries(changed).map(([id, fields]) => ({
      ...this.fields(id),
      ...fields,
      id,
    }));
    const ydoc = studioBoardToYDoc({ ...this.body, items: [...others, ...items] });
    deleteWhiteboardItems(ydoc, deleted);
    this.#commit(who, { title: this.title, body: studioBoardFromYDoc(ydoc) });
    ydoc.destroy();
  }
  discard(who: string): number {
    const record = this.records.get(who) ?? emptyStudioBoardRunChanges;
    const now = { title: this.title, body: this.body, assets: [] };
    const { state, kept } = takeBackStudioBoardRunChanges(now, record);
    this.records.delete(who);
    this.#commit(who, state, true);
    return kept;
  }
}

const sticky = (text: string, order = "V", x = 0): Fields => ({
  type: "sticky",
  order,
  box: [x, 0, 148, 148],
  color: "yellow",
  text,
});
const arrow = (from: string, to: string, order = "W"): Fields => ({
  type: "arrow",
  order,
  color: "ink",
  from: { itemId: from, at: [0, 0] },
  to: { itemId: to, at: [9, 9] },
});
const deskWith = (items: Record<string, Fields>) =>
  new Desk(
    Object.entries(items)
      .map(([id, fields]) => ({ ...fields, id }))
      .toSorted((a, b) => (a.id < b.id ? -1 : 1)),
  );

describe("a person at work on the same item", () => {
  it("keeps what they wrote on a sticky the run added, then deleted", () => {
    const desk = deskWith({});
    desk.put("run", "n", sticky("agent"));
    desk.set(person, "n", { text: "person" });
    desk.delete("run", "n");
    expect(desk.discard("run")).toBe(1);
    expect(desk.fields("n")).toEqual(sticky("person"));
  });

  it("keeps what they wrote on a sticky the run added, then wrote on again", () => {
    const desk = deskWith({});
    desk.put("run", "n", sticky("agent"));
    desk.set(person, "n", { text: "person" });
    desk.set("run", "n", { text: "agent again", color: "pink" });
    expect(desk.discard("run")).toBe(1);
    expect(desk.fields("n")).toMatchObject({ type: "sticky", text: "person" });
  });

  it("leaves deleted what they deleted, though the run brought it back", () => {
    const desk = deskWith({ a: sticky("a") });
    desk.set("run", "a", { text: "agent" });
    desk.delete(person, "a");
    desk.put("run", "a", sticky("agent"));
    desk.discard("run");
    expect(desk.body.items).toEqual([]);
  });

  it("brings back what they had brought back before", () => {
    for (const again of ["delete", "edit", "both"]) {
      const desk = deskWith({ a: sticky("a") });
      desk.delete("run", "a");
      desk.put(person, "a", sticky("a, theirs"));
      if (again !== "delete") desk.set("run", "a", { text: "agent" });
      if (again !== "edit") desk.delete("run", "a");
      desk.discard("run");
      expect({ again, a: desk.fields("a") }).toEqual({ again, a: sticky("a, theirs") });
    }
  });

  it("revives nothing someone else deleted again after it came back", () => {
    for (const who of [person, "other"]) {
      const desk = deskWith({ a: sticky("a") });
      desk.delete("run", "a");
      desk.put(person, "a", sticky("a"));
      desk.delete(who, "a");
      desk.discard("run");
      expect(desk.fields("a")).toBeNull();
      if (who !== person) desk.discard(who);
      expect(desk.fields("a")).toEqual(who === person ? null : sticky("a"));
    }
  });

  it("leaves a value they chose themselves, though the run had left the same", () => {
    const desk = deskWith({ a: sticky("a") });
    desk.set("run", "a", { color: "pink", text: "agent" });
    desk.set(person, "a", { color: "blue" });
    desk.set(person, "a", { color: "pink" });
    expect(desk.discard("run")).toBe(1);
    expect(desk.fields("a")).toEqual({ ...sticky("a"), color: "pink" });
  });

  it("takes back an arrow whose item went, and ties one again that came loose", () => {
    const desk = deskWith({ a: sticky("a"), b: sticky("b", "V", 400), ab: arrow("a", "b") });
    const { body } = desk;
    desk.put("run", "ba", arrow("b", "a", "X"));
    desk.delete("other", "b");
    expect(desk.fields("ba")!["from"]).not.toHaveProperty("itemId");
    expect(desk.discard("run")).toBe(0);
    expect(desk.fields("ba")).toBeNull();
    expect(desk.discard("other")).toBe(0);
    expect(desk.body).toEqual(body);
  });

  it("leaves an arrow loose whose item is gone for good", () => {
    const desk = deskWith({ a: sticky("a"), b: sticky("b", "V", 400), ab: arrow("a", "b") });
    desk.delete("run", "ab");
    desk.delete(person, "b");
    desk.discard("run");
    expect(desk.fields("ab")).toMatchObject({ from: { itemId: "a" }, to: { at: [9, 9] } });
    expect(desk.fields("ab")!["to"]).not.toHaveProperty("itemId");
  });

  it("keeps an arrow whose end they moved, whatever else the same save did", () => {
    const b = sticky("b", "V", 400);
    const to = { itemId: "c", at: [874, 74] };
    for (const [added, deleted] of [
      [{ c: sticky("c", "V", 800) }, []],
      [{ c: sticky("c", "V", 800) }, ["b"]],
      [{}, ["b"]],
    ] as const) {
      const desk = deskWith({ a: sticky("a"), b, ...(deleted.length > 0 ? { c: b } : {}) });
      desk.put("run", "ab", arrow("a", "b"));
      desk.save(person, { ...added, ab: { to } }, deleted);
      expect(desk.discard("run")).toBe(1);
      expect(desk.fields("ab")).toEqual({ ...arrow("a", "b"), to });
    }
    const desk = deskWith({ a: sticky("a"), b });
    desk.put("run", "ab", arrow("a", "b"));
    desk.save(person, { ab: { to: { at: [30, 700] } } }, ["b"]);
    desk.discard("run");
    expect(desk.fields("ab")).toMatchObject({ to: { at: [30, 700] } });
    // Joining a loose end to something new is theirs too.
    const other = deskWith({ a: sticky("a"), b });
    other.put("run", "ab", arrow("a", "b"));
    other.delete(person, "b");
    other.save(person, { c: sticky("c", "V", 800), ab: { to } }, []);
    other.discard("run");
    expect(other.fields("ab")).toMatchObject({ to });
  });

  it("takes back an arrow that came loose and was put back as they undid a delete", () => {
    const desk = deskWith({ a: sticky("a"), b: sticky("b", "V", 400) });
    desk.put("run", "ab", arrow("a", "b"));
    desk.delete(person, "b");
    desk.save(person, { b: sticky("b", "V", 400), ab: arrow("a", "b") }, []);
    expect(desk.discard("run")).toBe(0);
    expect(desk.fields("ab")).toBeNull();
  });

  it("never takes an arrow another run brought back with another end for its own", () => {
    const desk = deskWith({ a: sticky("a"), b: sticky("b", "V", 400), c: sticky("c", "V", 800) });
    desk.put("run", "ab", arrow("a", "b"));
    desk.delete("other", "ab");
    desk.put("other", "ab", arrow("a", "c"));
    desk.discard("run");
    expect(desk.fields("ab")).toEqual(arrow("a", "c"));
  });

  it("counts a name that became theirs, though the run changed something else since", () => {
    const desk = deskWith({ a: sticky("a") });
    desk.rename("run", "One");
    desk.rename(person, "Mine");
    desk.rename(person, "One");
    desk.set("run", "a", { text: "agent" });
    expect(desk.discard("run")).toBe(1);
    expect(desk.title).toBe("One");
  });

  it("takes back a name only while it is the run's", () => {
    const desk = deskWith({});
    desk.rename("run", "One");
    desk.rename(person, "Mine");
    desk.rename("run", "Two");
    expect(desk.discard("run")).toBe(0);
    expect(desk.title).toBe("Mine");
    desk.rename("next", "Three");
    desk.rename(person, "Mine 2");
    expect(desk.discard("next")).toBe(1);
    expect(desk.title).toBe("Mine 2");
  });

  it("keeps a bounded record, however often two change the same thing in turn", () => {
    const desk = deskWith({ a: sticky("a") });
    for (let turn = 0; turn < 300; turn += 1) {
      desk.set("run", "a", { text: `${turn} `.repeat(500) });
      if (turn < 299) desk.set(person, "a", { text: `person ${turn}` });
    }
    const record = desk.records.get("run")!;
    expect(JSON.stringify(record).length).toBeLessThan(40_000);
    expect(summarizeStudioBoardRunChanges(record).changed).toEqual({ sticky: 1 });
    desk.discard("run");
    expect(desk.fields("a")).toEqual(sticky("person 298"));
  });
});

/**
 * Who wrote what, one write on top of the other. Taking a run back removes
 * its writes from the top until someone else's shows.
 */
type Writes = Array<{ who: string; readonly value: unknown }>;
interface Life {
  /** Who added, deleted or brought back the item. */
  who: string;
  /** `null` while the item is deleted. */
  readonly fields: Map<string, Writes> | null;
  readonly under: Life | null;
}
const modelled = ["order", "box", "color", "text"];

class Model {
  readonly items = new Map<string, Life>();
  /** Arrows a run brought back with other ends than it had found: only what the person did is told for them. */
  readonly rejoined = new Set<string>();

  constructor(desk: Desk) {
    for (const { id, ...fields } of desk.body.items) this.items.set(id, this.#life(person, fields));
  }
  #life(who: string, fields: Fields, under: Life | null = null): Life {
    const names = modelled.filter((name) => name in fields);
    return {
      who,
      fields: new Map(names.map((name) => [name, [{ who, value: fields[name] }]])),
      under,
    };
  }
  set(who: string, id: string, fields: Fields) {
    const life = this.items.get(id)!;
    for (const [name, value] of Object.entries(fields)) {
      const writes = life.fields?.get(name);
      const top = writes?.at(-1);
      if (writes === undefined || top === undefined || same(top.value, value)) continue;
      if (top.who !== who || (writes.length === 1 && life.who !== who)) {
        writes.push({ who, value });
        continue;
      }
      writes.pop();
      // A run that puts back what it found has written nothing.
      const isPutBack = who !== person && writes.length > 0 && same(writes.at(-1)!.value, value);
      if (!isPutBack) writes.push({ who, value });
    }
  }
  /** Goes on from what is there, nobody's in particular. */
  start(id: string, fields: Fields | null) {
    const none = { who: "nobody", fields: null, under: null };
    this.items.set(id, fields === null ? none : this.#life("nobody", fields));
  }
  /** The person puts an arrow's end elsewhere. */
  moveEnd(id: string, name: string, value: unknown) {
    this.items.get(id)!.fields!.set(name, [{ who: person, value }]);
  }
  valueOf(id: string, name: string): unknown {
    return this.items.get(id)?.fields?.get(name)?.at(-1)?.value;
  }
  isPersons(id: string, name?: string): boolean {
    const life = this.items.get(id);
    if (name !== undefined) return life?.fields?.get(name)?.at(-1)?.who === person;
    return (
      life !== undefined &&
      (life.who === person ||
        [...(life.fields ?? [])].some(
          ([field, writes]) => field !== "order" && writes.some((write) => write.who === person),
        ))
    );
  }
  #isUntouched({ who, fields }: Life) {
    return [...(fields ?? [])].every(
      ([name, writes]) => name === "order" || writes.every((write) => write.who === who),
    );
  }
  delete(who: string, id: string) {
    const life = this.items.get(id)!;
    // A run that deletes what it added has done neither.
    const isOwn = who !== person && life.who === who && this.#isUntouched(life);
    if (!isOwn) this.items.set(id, { who, fields: null, under: life });
    else if (life.under === null) this.items.delete(id);
    else this.items.set(id, life.under);
  }
  put(who: string, id: string, fields: Fields) {
    const gone = this.items.get(id) ?? null;
    if (who === person || gone === null || gone.who !== who || gone.under === null) {
      this.items.set(id, this.#life(who, fields, gone));
      return;
    }
    // A run that brings back what it deleted goes on where it was.
    this.items.set(id, gone.under);
    this.set(who, id, fields);
  }
  discard(who: string) {
    for (const [id, top] of this.items) {
      let life: Life | null = top;
      while (life !== null) {
        for (const writes of life.fields?.values() ?? []) {
          while (writes.length > 1 && writes.at(-1)!.who === who) writes.pop();
        }
        if (life.who !== who || !this.#isUntouched(life)) break;
        life = life.under;
      }
      if (life === null) this.items.delete(id);
      else this.items.set(id, life);
    }
  }
  fields(id: string): Fields | null {
    const life = this.items.get(id);
    return life?.fields == null
      ? null
      : Object.fromEntries(
          [...life.fields].flatMap(([name, writes]) =>
            modelled.includes(name) ? [[name, writes.at(-1)!.value]] : [],
          ),
        );
  }
}
const itemOf = (end: unknown): string | undefined =>
  typeof end === "object" && end !== null && "itemId" in end ? String(end.itemId) : undefined;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const pick = (fields: Fields | null) =>
  fields === null
    ? null
    : Object.fromEntries(
        modelled.flatMap((name) => (name in fields ? [[name, fields[name]]] : [])),
      );

const seeds = 1_500;
const stepsEach = 40;

describe("two runs and a person in many orders", () => {
  it(`agrees with who wrote what last, over ${seeds} orders of ${stepsEach} steps`, () => {
    const seen = { discards: 0, kept: 0, revived: 0, removed: 0, changed: 0, ends: 0 };
    for (let seed = 1; seed <= seeds; seed += 1) {
      let state = (seed * 7919) % 2147483647;
      const random = (below: number) => {
        state = (state * 48271) % 2147483647;
        return state % below;
      };
      const pickOf = <Value>(values: ReadonlyArray<Value>) => values[random(values.length)]!;
      const desk = deskWith({
        a: sticky("a"),
        b: sticky("b", "V1", 400),
        c: sticky("c", "V2", 800),
        ab: arrow("a", "b"),
      });
      const model = new Model(desk);
      /** Every state an item was in, to bring back as from the board's history. */
      const past = new Map<string, Array<Fields>>();
      const remember = () => {
        for (const { id, ...fields } of desk.body.items) {
          const states = past.get(id) ?? [];
          if (!same(states.at(-1), fields)) past.set(id, [...states, fields]);
        }
      };
      /** What the person deleted last, with the ends that came loose: for undo. */
      let undoable: Record<string, Fields> = {};
      const joinedTo = (gone: ReadonlyArray<string>) =>
        Object.fromEntries(
          desk.body.items.flatMap(({ id, from, to }) => {
            const ends = Object.entries({ from, to }).filter(([, end]) =>
              gone.includes(itemOf(end) ?? ""),
            );
            return ends.length === 0 || gone.includes(id) ? [] : [[id, Object.fromEntries(ends)]];
          }),
        );
      const runs = ["r0", "r1"];
      let named = 2;
      let made = 0;
      for (let step = 0; step < stepsEach; step += 1) {
        remember();
        const who = pickOf([person, ...runs, ...runs]);
        const here = desk.body.items.map(({ id }) => id);
        const placed = here.filter((id) => desk.fields(id)!["type"] !== "arrow");
        const gone = [...past.keys()].filter((id) => !here.includes(id));
        const what = random(24);
        if (what < 8 && here.length > 0) {
          const id = pickOf(here);
          const isArrow = !placed.includes(id);
          const fields: Fields = pickOf<Fields>([
            { color: pickOf(["ink", "pink", "blue"]) },
            { order: `W${random(4)}1` },
            ...(isArrow
              ? []
              : [
                  { text: pickOf(["one", "two", "three"]) },
                  { box: [pickOf([0, 100, 200]), 0, 148, 148], text: pickOf(["one", "two"]) },
                ]),
          ]);
          const other = random(3) === 0 ? pickOf(placed.length > 0 ? placed : [id]) : id;
          if (other === id || isArrow) {
            desk.set(who, id, fields);
            model.set(who, id, fields);
          } else {
            desk.save(who, { [id]: fields, [other]: { color: "pink" } }, []);
            model.set(who, id, fields);
            model.set(who, other, { color: "pink" });
          }
        } else if (what < 11 && here.length > 0) {
          const id = pickOf(here);
          if (who === person) undoable = { ...joinedTo([id]), [id]: desk.fields(id)! };
          desk.delete(who, id);
          model.delete(who, id);
        } else if (what < 14 && gone.length > 0) {
          const id = pickOf(gone);
          const { from, to, ...fields } = pickOf(past.get(id)!);
          // As from the history, but an arrow's ends only join what is there.
          const free = (end: unknown) => {
            const itemId = itemOf(end);
            return itemId !== undefined && here.includes(itemId) ? end : { at: [1, 1] };
          };
          const ends = from === undefined ? {} : { from: free(from), to: free(to) };
          const last = past.get(id)!.at(-1)!;
          if (from !== undefined && !(same(last["from"], ends.from) && same(last["to"], ends.to))) {
            if (who !== person) model.rejoined.add(id);
          }
          desk.put(who, id, { ...fields, ...ends });
          model.put(who, id, fields);
        } else if (what >= 22 && Object.keys(undoable).length > 0) {
          // The person undoes a delete: the item is back, and each end that is still loose at it.
          const changed = Object.entries(undoable).filter(([id, was]) =>
            "type" in was
              ? !here.includes(id)
              : here.includes(id) &&
                Object.keys(was).every((name) => itemOf(desk.fields(id)![name]) === undefined) &&
                !["from", "to"].some((name) => model.isPersons(id, name)),
          );
          const isBack = changed.some(([, was]) => "type" in was);
          undoable = {};
          if (!isBack) continue;
          const gained = Object.fromEntries(changed);
          for (const [id, was] of changed) {
            if ("type" in was) model.put(person, id, was);
          }
          for (const [id, was] of changed) {
            if (!("type" in was)) continue;
            for (const name of ["from", "to"]) {
              const target = itemOf(was[name]);
              if (target !== undefined && !here.includes(target)) {
                gained[id] = { ...gained[id], [name]: { at: [1, 1] } };
              }
            }
          }
          desk.save(person, gained, []);
        } else if (what >= 20 && placed.length < here.length) {
          // The person moves an arrow's end, along with something else in the same save.
          const id = pickOf(here.filter((each) => !placed.includes(each)));
          const name = pickOf(["from", "to"]);
          const old = itemOf(desk.fields(id)![name]);
          const kind = random(4);
          made += 1;
          const target = kind === 0 ? `n${made}` : kind === 1 ? undefined : pickOf([...placed, ""]);
          const isJoined = target !== undefined && target !== "" && target !== old;
          const end = isJoined ? { itemId: target, at: [made, 1] } : { at: [made, 5_000] };
          const isOldGone = old !== undefined && random(2) === 0;
          const added = kind === 0 ? { [`n${made}`]: sticky("one") } : {};
          desk.save(person, { ...added, [id]: { [name]: end } }, isOldGone ? [old] : []);
          if (kind === 0) model.put(person, `n${made}`, sticky("one"));
          model.moveEnd(id, name, end);
          if (isOldGone) model.delete(person, old);
          seen.ends += 1;
        } else if (what < 17) {
          made += 1;
          const id = `n${made}`;
          const joins = random(2) === 0 && placed.length > 1;
          const fields = joins ? arrow(placed[0]!, pickOf(placed.slice(1))) : sticky("one");
          desk.put(who, id, fields);
          model.put(who, id, fields);
        } else if (what < 19) {
          const at = random(2);
          const run = runs[at]!;
          runs[at] = `r${named}`;
          named += 1;
          if (what === 17 && random(3) === 0) {
            // Kept: what it did is the board's now, whoever wrote it.
            desk.records.delete(run);
            continue;
          }
          const before = new Map(desk.body.items.map(({ id }) => [id, pick(desk.fields(id))]));
          const theirs = desk.body.items.flatMap(({ id, ...fields }) =>
            ["from", "to"]
              .filter((name) => model.isPersons(id, name) && !model.rejoined.has(id))
              .map((name) => ({ id, name, end: fields[name], put: model.valueOf(id, name) })),
          );
          const persons = new Set([...before.keys()].filter((id) => model.isPersons(id)));
          const kept = desk.discard(run);
          model.discard(run);
          seen.discards += 1;
          seen.kept += kept;
          const context = `seed ${seed}, step ${step}`;
          const [expected, found]: [Array<unknown>, Array<unknown>] = [[], []];
          const after = desk.body.items.map(({ id }) => id);
          for (const id of new Set([...before.keys(), ...model.items.keys(), ...after])) {
            const [was, is] = [before.get(id) ?? null, pick(desk.fields(id))];
            if (was === null && is !== null) seen.revived += 1;
            if (was !== null && is === null) seen.removed += 1;
            if (was !== null && is !== null && !same(was, is)) seen.changed += 1;
            if (model.rejoined.has(id)) {
              expected.push([context, id, persons.has(id) || is !== null]);
              found.push([context, id, is !== null]);
              if ((is === null) !== (model.fields(id) === null)) model.start(id, desk.fields(id));
              continue;
            }
            expected.push([context, id, model.fields(id)]);
            found.push([context, id, is]);
          }
          const left = new Set(desk.body.items.map(({ id }) => id));
          const dangling = desk.body.items
            .flatMap((item) => [item["from"], item["to"]])
            .filter((end) => !left.has(itemOf(end) ?? "a") && itemOf(end) !== undefined);
          for (const { id, name, end, put } of theirs) {
            const target = itemOf(end);
            // It comes loose only as what it joins was the run's own.
            if (target !== undefined && !left.has(target)) continue;
            // One already loose, since what the person joined it to is gone, may lie elsewhere.
            if (target === undefined && !left.has(itemOf(put) ?? id)) {
              expected.push([context, id, undefined]);
              found.push([context, id, itemOf(desk.fields(id)?.[name])]);
              continue;
            }
            const now = desk.fields(id)?.[name];
            // It is joined again as the run's delete is taken back.
            expected.push([context, id, same(now, put) ? put : end]);
            found.push([context, id, now]);
          }
          const isValid = checkStudioBoardBody(desk.body, new Set()).ok;
          const { unreadable } = whiteboardFromStudioBoard(desk.body);
          expected.push([context, true, 0, []]);
          found.push([context, isValid, unreadable, dangling]);
          // oxlint-disable-next-line vitest/no-conditional-expect -- a step is a Discard or it is not
          expect(found).toEqual(expected);
        }
      }
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(500);
  }, 30_000);

  it("leaves the board as it was when nobody else touched what the run did", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      let state = seed * 104_729;
      const random = (below: number) => {
        state = (state * 48271) % 2147483647;
        return state % below;
      };
      const desk = deskWith({ a: sticky("a"), b: sticky("b", "V1", 400), ab: arrow("a", "b") });
      const { body, title } = desk;
      const gone: Array<StudioBoardItem> = [];
      for (let step = 0; step < 15; step += 1) {
        const item = desk.body.items[random(Math.max(1, desk.body.items.length))];
        const what = random(6);
        if (what === 0) desk.put("run", `n${step}`, sticky("n"));
        else if (what === 1) desk.rename("run", `Name ${random(3)}`);
        else if (what === 2 && gone.length > 0) {
          const { id, ...fields } = gone.pop()!;
          if (desk.fields(id) === null && fields["type"] !== "arrow") desk.put("run", id, fields);
        } else if (item === undefined) continue;
        else if (what === 3) {
          gone.push(item);
          desk.delete("run", item.id);
        } else if (what === 4) desk.set("run", item.id, { color: ["pink", "blue"][random(2)] });
        else desk.set("run", item.id, { order: `W${step}1` });
      }
      const kept = desk.discard("run");
      expect({ seed, kept, title: desk.title, body: desk.body }).toEqual({
        seed,
        kept: 0,
        title,
        body,
      });
    }
  });
});
