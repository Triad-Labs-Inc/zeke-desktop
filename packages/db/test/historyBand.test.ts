import { assert, describe, it } from "@effect/vitest";
import {
  historyBand,
  historySequenceOf,
  historyStatusOf,
  isTsAfterTs,
  microsTs,
  tsMicros,
} from "../src/historyBand.ts";

/** The band's rules on their own: no database. Every `ts` is invented. */

const copy = {
  top: 1000 + historyBand,
  boundaryTs: "1790000000.000500",
  fromTs: null,
  oldestTs: "1780000000.000000",
};

describe("a history copy's band", () => {
  it("reads a Slack ts as microseconds, and back", () => {
    assert.strictEqual(tsMicros("1790000000.000500"), 1_790_000_000_000_500n);
    assert.strictEqual(microsTs(1_790_000_000_000_500n), "1790000000.000500");
    assert.isUndefined(tsMicros("1790000000.5"));
    assert.isUndefined(tsMicros("1790000000.0005001"));
    assert.isUndefined(tsMicros("abc"));
    assert.isTrue(isTsAfterTs("1790000000.000501", "1790000000.000500"));
    assert.isTrue(isTsAfterTs("10000000000.000000", "9999999999.999999"));
    assert.isFalse(isTsAfterTs("1790000000.000500", "1790000000.000500"));
    assert.isFalse(isTsAfterTs("x", "1790000000.000500"));
  });

  it("gives each ts the sequence it names, in Slack's order, below the band's top", () => {
    const boundary = historySequenceOf(copy, copy.boundaryTs);
    const older = historySequenceOf(copy, "1789999999.000500");
    const reply = historySequenceOf(copy, "1789999999.000501");
    assert.strictEqual(boundary, copy.top - 1);
    assert.strictEqual(older, copy.top - 1 - 1_000_000);
    assert.strictEqual(reply, (older ?? 0) + 1);
    // After the boundary, at or before where the copy stops, or of another shape: not the copy's.
    assert.isUndefined(historySequenceOf(copy, "1790000000.000501"));
    assert.isUndefined(historySequenceOf(copy, copy.oldestTs));
    assert.isUndefined(historySequenceOf({ ...copy, fromTs: "1789999999.000500" }, "1789999999.000500"));
    assert.isUndefined(historySequenceOf(copy, "1789999999.5"));
    // The oldest it takes is still above the sequences before the band.
    const oldest = historySequenceOf(copy, "1780000000.000001");
    assert.isAbove(oldest ?? 0, 1000);
  });

  it("estimates progress by the time copied, and is 100 only when done", () => {
    assert.isNull(historyStatusOf(null));
    const stored = {
      state: "copying",
      boundaryTs: "1790000000.000000",
      fromTs: null,
      oldestTs: "1780000000.000000",
      walkTs: null,
    };
    assert.deepStrictEqual(historyStatusOf(stored), { state: "copying", percent: 0, since: null });
    const half = historyStatusOf({ ...stored, walkTs: "1785000000.000000" });
    assert.strictEqual(half?.percent, 50);
    assert.strictEqual(half?.since, new Date(1_785_000_000_000).toISOString());
    // Where it started from counts as where it stops, when later.
    assert.strictEqual(
      historyStatusOf({ ...stored, fromTs: "1788000000.000000", walkTs: "1789000000.000000" })
        ?.percent,
      50,
    );
    assert.strictEqual(historyStatusOf({ ...stored, walkTs: "1780000000.000000" })?.percent, 99);
    assert.strictEqual(historyStatusOf({ ...stored, state: "done" })?.percent, 100);
    assert.strictEqual(historyStatusOf({ ...stored, state: "failed" })?.state, "failed");
  });
});
