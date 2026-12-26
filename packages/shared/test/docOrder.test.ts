import { assert, describe, it } from "@effect/vitest";
import {
  byOrder,
  type Ordered,
  type OrderedRef,
  orderKeyBetween,
  orderKeyMaxLength,
  placeAfter,
} from "../src/docOrder.ts";

/** The same numbers every run (mulberry32). */
const randomFrom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

type Item = Ordered & OrderedRef<"doc" | "folder"> & { readonly position: string | null };

const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

const item = (id: string, position: string | null, age = 0, kind: Item["kind"] = "doc"): Item => ({
  kind,
  id,
  position,
  createdAt: day(-age),
});

const ref = (id: string, kind: Item["kind"] = "doc"): OrderedRef<"doc" | "folder"> => ({
  kind,
  id,
});

const idsOf = (items: ReadonlyArray<Item>) => items.toSorted(byOrder).map((each) => each.id);

/** `items` once the keys `placeAfter` answers are written. */
const placed = (
  items: ReadonlyArray<Item>,
  moving: OrderedRef<"doc" | "folder">,
  after: OrderedRef<"doc" | "folder"> | null,
) => {
  const changes = placeAfter(items, moving, after);
  assert.isDefined(changes);
  return items.map((each) => {
    const change = changes?.find((one) => one.id === each.id && one.kind === each.kind);
    return change === undefined ? each : { ...each, position: change.position };
  });
};

describe("orderKeyBetween", () => {
  it("answers a key strictly between its neighbours", () => {
    assert.strictEqual(orderKeyBetween(null, null), "a0");
    assert.strictEqual(orderKeyBetween("a0", null), "a1");
    assert.strictEqual(orderKeyBetween("az", null), "b00");
    assert.strictEqual(orderKeyBetween(null, "a0"), "Zz");
    assert.strictEqual(orderKeyBetween(null, "b00"), "az");
    assert.strictEqual(orderKeyBetween("a0", "a1"), "a0V");
    assert.strictEqual(orderKeyBetween("a0", "a0V"), "a0G");
    assert.strictEqual(orderKeyBetween("a0", "a01"), "a00V");
    assert.strictEqual(orderKeyBetween("a0", "a5"), "a1");
    assert.strictEqual(orderKeyBetween(null, "a0V"), "a0");
  });

  it("answers nothing when there is no room or a neighbour is no key", () => {
    assert.isUndefined(orderKeyBetween("a0", "a0"));
    assert.isUndefined(orderKeyBetween("a1", "a0"));
    for (const bad of ["", "0", "a", "b0", "a0V0", "a0-", "a0é"]) {
      assert.isUndefined(orderKeyBetween(bad, null), bad);
      assert.isUndefined(orderKeyBetween(null, bad), bad);
    }
  });

  it("takes the keys the first migration wrote, on every side", () => {
    assert.strictEqual(orderKeyBetween(null, "d0000"), "czzz");
    assert.strictEqual(orderKeyBetween("d0000", "d0001"), "d0000V");
    assert.strictEqual(orderKeyBetween("d000z", null), "d0010");
  });

  it("keeps its order over thousands of random inserts", () => {
    const random = randomFrom(7);
    const keys: Array<string> = [];
    for (let round = 0; round < 5000; round += 1) {
      const at = Math.floor(random() * (keys.length + 1));
      const key = orderKeyBetween(keys[at - 1] ?? null, keys[at] ?? null);
      assert.isDefined(key);
      keys.splice(at, 0, key ?? "");
    }
    assert.deepStrictEqual(
      keys,
      [...new Set(keys)].toSorted((a, b) => (a < b ? -1 : 1)),
    );
  });

  it("stays short at either end, and gives up past the longest key in the middle", () => {
    let top = "a0";
    let bottom = "a0";
    for (let round = 0; round < 10_000; round += 1) {
      top = orderKeyBetween(null, top) ?? "";
      bottom = orderKeyBetween(bottom, null) ?? "";
    }
    assert.isAtMost(top.length, 4);
    assert.isAtMost(bottom.length, 4);

    let next: string | undefined = "a1";
    let rounds = 0;
    while (next !== undefined) {
      assert.isAtMost(next.length, orderKeyMaxLength);
      next = orderKeyBetween("a0", next);
      rounds += 1;
    }
    assert.isAbove(rounds, 100);
  });
});

describe("byOrder", () => {
  it("puts items with no key first, newest first, then goes by key, then by id", () => {
    assert.deepStrictEqual(
      idsOf([
        item("keyed-b", "a1"),
        item("old", null, 9),
        item("keyed-a", "Zz"),
        item("new", null, 1),
        item("same-2", "a5"),
        item("same-1", "a5"),
      ]),
      ["new", "old", "keyed-a", "keyed-b", "same-1", "same-2"],
    );
    const { position: _position, ...older } = item("older-server", null, 5);
    assert.isBelow(byOrder(older, item("keyed", "a0")), 0);
  });
});

describe("placeAfter", () => {
  const abc = [item("a", "a0"), item("b", "a1"), item("c", "a2")];

  it("changes one row for one drop", () => {
    assert.deepStrictEqual(placeAfter(abc, ref("c"), ref("a")), [
      { kind: "doc", id: "c", position: "a0V" },
    ]);
    assert.deepStrictEqual(placeAfter(abc, ref("c"), null), [
      { kind: "doc", id: "c", position: "Zz" },
    ]);
    assert.deepStrictEqual(placeAfter(abc, ref("a"), ref("c")), [
      { kind: "doc", id: "a", position: "a3" },
    ]);
    assert.deepStrictEqual(placeAfter(abc, ref("x", "folder"), ref("a")), [
      { kind: "folder", id: "x", position: "a0V" },
    ]);
  });

  it("changes nothing for an item that is there already", () => {
    assert.deepStrictEqual(placeAfter(abc, ref("b"), ref("a")), []);
    assert.deepStrictEqual(placeAfter(abc, ref("a"), null), []);
    assert.deepStrictEqual(placeAfter([item("only", null)], ref("only"), null), []);
  });

  it("refuses to go after an item that is not in the place, itself, or another kind", () => {
    assert.isUndefined(placeAfter(abc, ref("a"), ref("gone")));
    assert.isUndefined(placeAfter(abc, ref("a"), ref("a")));
    assert.isUndefined(placeAfter(abc, ref("a"), ref("b", "folder")));
  });

  it("gives keys to the new items it goes above, never to those it goes below", () => {
    const items = [item("n1", null, 1), item("n2", null, 2), item("n3", null, 3), ...abc];
    const after = placed(items, ref("c"), ref("n1"));
    assert.deepStrictEqual(idsOf(after), ["n1", "c", "n2", "n3", "a", "b"]);
    assert.isNull(after.find((each) => each.id === "n1")?.position);
    assert.deepStrictEqual(idsOf(placed(items, ref("b"), null)), ["b", "n1", "n2", "n3", "a", "c"]);
    assert.deepStrictEqual(idsOf(placed(items, ref("n1"), ref("b"))), [
      "n2",
      "n3",
      "a",
      "b",
      "n1",
      "c",
    ]);
  });

  it("gives the whole place fresh keys only between two equal ones", () => {
    const items = [item("a", "a0"), item("b", "a3"), item("c", "a3"), item("d", "a9")];
    const changes = placeAfter(items, ref("d"), ref("b"));
    assert.deepStrictEqual(changes, [
      { kind: "doc", id: "b", position: "a1" },
      { kind: "doc", id: "d", position: "a2" },
    ]);
    assert.deepStrictEqual(idsOf(placed(items, ref("d"), ref("b"))), ["a", "b", "d", "c"]);
    // Equal keys elsewhere are left alone.
    assert.strictEqual(placeAfter(items, ref("d"), ref("a"))?.length, 1);
  });

  it("does what a list does, whatever was dropped where", () => {
    const random = randomFrom(42);
    const pick = (most: number) => Math.floor(random() * most);
    for (let round = 0; round < 200; round += 1) {
      let items: ReadonlyArray<Item> = Array.from({ length: 2 + pick(9) }, (_, n) =>
        item(
          `i${n}`,
          random() < 0.4 ? null : `a${pick(5)}`,
          pick(4),
          random() < 0.3 ? "folder" : "doc",
        ),
      );
      for (let drop = 0; drop < 20; drop += 1) {
        const order = items.toSorted(byOrder);
        const moving = order[pick(order.length)] ?? items[0]!;
        const others = order.filter((each) => each !== moving);
        const at = pick(others.length + 1);
        items = placed(items, moving, others[at - 1] ?? null);
        assert.deepStrictEqual(idsOf(items), [
          ...others.slice(0, at).map((each) => each.id),
          moving.id,
          ...others.slice(at).map((each) => each.id),
        ]);
      }
    }
  });
});
