import { assert, describe, it } from "@effect/vitest";
import { SlackHistoryFailure } from "@zeke/shared";
import {
  copyLowerTs,
  copyOldestTs,
  historyBand,
  historySequenceOf,
  historyStatusOf,
  isTsAfterTs,
  microsTs,
  tsMicros,
} from "../src/historyBand.ts";
import { slackHistoryFailures } from "../src/schema.ts";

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
    assert.isUndefined(
      historySequenceOf({ ...copy, fromTs: "1789999999.000500" }, "1789999999.000500"),
    );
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

  it("says why a copy failed, and reads only a stored copy of the right shape", () => {
    const stored = {
      state: "failed",
      failure: "unlinked",
      boundaryTs: "1790000000.000000",
      fromTs: null,
      oldestTs: "1780000000.000000",
      walkTs: null,
    };
    assert.deepStrictEqual(historyStatusOf(stored), {
      state: "failed",
      percent: 0,
      since: null,
      failure: "unlinked",
    });
    assert.deepStrictEqual(historyStatusOf({ ...stored, failure: "something else" }), {
      state: "failed",
      percent: 0,
      since: null,
    });
    assert.isNull(historyStatusOf({ ...stored, fromTs: 12 }));
    assert.isNull(historyStatusOf({ ...stored, walkTs: 12 }));
    // The database's list and the shared Schema's are one list.
    assert.deepStrictEqual([...slackHistoryFailures], [...SlackHistoryFailure.literals]);
  });

  it("takes the later of where it started from and how far back it reads, and runs for threads past its fromTs", () => {
    assert.strictEqual(copyLowerTs({ fromTs: null, oldestTs: "1.000000" }), "1.000000");
    assert.strictEqual(copyLowerTs({ fromTs: "2.000000", oldestTs: "1.000000" }), "2.000000");
    assert.strictEqual(copyLowerTs({ fromTs: "1.000000", oldestTs: "2.000000" }), "2.000000");
    const now = 1_790_000_000_000;
    // An empty channel reads nothing; any other boundary reads 180 days back.
    assert.isUndefined(copyOldestTs("0.000000", now));
    assert.strictEqual(copyOldestTs("1789999000.000000", now), "1774448000.000000");
  });
});
