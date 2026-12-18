import { docFormatVersion, docStartFormatVersion, docTitleMaxLength } from "@zeke/shared/docRules";
import {
  docCheckDeadlineSeconds,
  docCheckIntervalSeconds,
  docSyncCloseCodes,
} from "@zeke/shared/docSyncProtocol";
import { assert, describe, it } from "vitest";
import {
  copyTitleOf,
  docCheckDelayMillis,
  docMaxUpdateBytes,
  docReactionToClose,
  groupForFrames,
  isKnownDocFormat,
} from "../src/docSyncRules.ts";

describe("docSyncRules", () => {
  it("reads the room's close codes", () => {
    assert.strictEqual(docReactionToClose(docSyncCloseCodes.accessEnded), "access-ended");
    assert.strictEqual(docReactionToClose(docSyncCloseCodes.docDeleted), "deleted");
    assert.strictEqual(docReactionToClose(docSyncCloseCodes.checkAgain), "check-again");
    assert.strictEqual(docReactionToClose(docSyncCloseCodes.policyViolation), "reconnect-later");
    assert.strictEqual(docReactionToClose(1006), "reconnect-later");
  });

  it("checks a little before the interval, always within the room's deadline", () => {
    assert.strictEqual(docCheckDelayMillis(1), docCheckIntervalSeconds * 1000);
    assert.strictEqual(docCheckDelayMillis(0), Math.round(docCheckIntervalSeconds * 1000 * 0.85));
    assert.isBelow(docCheckDelayMillis(1), docCheckDeadlineSeconds * 1000);
  });

  it("edits only the formats this app knows", () => {
    assert.isTrue(isKnownDocFormat(docFormatVersion));
    assert.isTrue(isKnownDocFormat(0));
    assert.isFalse(isKnownDocFormat(docFormatVersion + 1));
  });

  it("knows each kind's formats apart: a deck or workbook past its kind's newest is read-only", () => {
    for (const kind of ["slides", "sheets"] as const) {
      assert.isTrue(isKnownDocFormat(docStartFormatVersion, kind));
      assert.isFalse(isKnownDocFormat(docStartFormatVersion + 1, kind));
    }
    assert.isTrue(isKnownDocFormat(docFormatVersion, "doc"));
  });

  it("titles a rescued copy within the limit", () => {
    assert.strictEqual(copyTitleOf("Plan"), "Plan (copy)");
    assert.strictEqual(copyTitleOf("   "), "Untitled (copy)");
    const long = copyTitleOf("🙂".repeat(300));
    assert.strictEqual(Array.from(long).length, docTitleMaxLength);
    assert.isTrue(long.endsWith(" (copy)"));
  });

  it("groups updates into frames within the frame limit", () => {
    const small = { update: new Uint8Array(10) };
    const big = { update: new Uint8Array(docMaxUpdateBytes - 5) };
    // The big one fits with neither neighbour.
    assert.deepStrictEqual(
      groupForFrames([small, small, big, small]).map((group) => group.length),
      [2, 1, 1],
    );
    assert.deepStrictEqual(
      groupForFrames([small, small, small]).map((group) => group.length),
      [3],
    );
    assert.deepStrictEqual(groupForFrames([]), []);
  });
});
