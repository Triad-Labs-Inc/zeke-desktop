import { docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { assert, describe, it } from "vitest";
import {
  docReactionToCheckFailure,
  docReactionToTryOutcome,
  type DocOpenEnd,
} from "../src/docConnectionRules.ts";

const ended = (end: DocOpenEnd) => docReactionToTryOutcome({ kind: "ended", end, upMillis: 5 });

describe("docConnectionRules", () => {
  it("reads a failed check: a refused token ends the session, a missing doc the access", () => {
    assert.strictEqual(docReactionToCheckFailure("unauthorized"), "session-ended");
    assert.strictEqual(docReactionToCheckFailure("not-found"), "access-ended");
    assert.strictEqual(docReactionToCheckFailure("other"), "reconnect-later");
  });

  it("checks after a socket that never opened, and waits when the check passes", () => {
    assert.deepStrictEqual(docReactionToTryOutcome({ kind: "not-opened" }), {
      kind: "check",
      reason: "not-opened",
      whenPassed: "reconnect-later",
    });
  });

  it("checks when the room asks to, and comes back at once when the check passes", () => {
    assert.deepStrictEqual(ended({ kind: "closed", code: docSyncCloseCodes.checkAgain }), {
      kind: "check",
      reason: "check-again",
      whenPassed: "reconnect-now",
    });
  });

  it("reacts to every other end without a check", () => {
    assert.deepStrictEqual(ended({ kind: "closed", code: docSyncCloseCodes.accessEnded }), {
      kind: "react",
      reaction: "access-ended",
    });
    assert.deepStrictEqual(ended({ kind: "closed", code: docSyncCloseCodes.docDeleted }), {
      kind: "react",
      reaction: "deleted",
    });
    assert.deepStrictEqual(ended({ kind: "closed", code: docSyncCloseCodes.policyViolation }), {
      kind: "react",
      reaction: "reconnect-later",
    });
    assert.deepStrictEqual(ended({ kind: "closed", code: 1006 }), {
      kind: "react",
      reaction: "reconnect-later",
    });
    assert.deepStrictEqual(ended({ kind: "lost" }), {
      kind: "react",
      reaction: "reconnect-later",
    });
    assert.deepStrictEqual(ended({ kind: "refused" }), {
      kind: "react",
      reaction: "session-ended",
    });
    assert.deepStrictEqual(ended({ kind: "access-ended" }), {
      kind: "react",
      reaction: "access-ended",
    });
  });
});
