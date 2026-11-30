import { assert, describe, it } from "@effect/vitest";
import {
  editBlockedReason,
  editLastOf,
  editProblemLine,
  lastEditable,
} from "../src/renderer/lib/messageEdits.ts";

/** The window's rules of editing (`lib/messageEdits.ts`), run directly. */

describe("editBlockedReason", () => {
  it("is off while the server cannot be reached or the sign-in is checked", () => {
    assert.strictEqual(editBlockedReason("available", false), null);
    assert.strictEqual(editBlockedReason("available", true), "You are offline");
    assert.strictEqual(editBlockedReason("offline", false), "You are offline");
    assert.strictEqual(editBlockedReason("unconfirmed", true), "Checking your sign-in");
  });
});

describe("editProblemLine", () => {
  it("says why, after Not saved", () => {
    assert.strictEqual(editProblemLine("offline"), "Not saved. You are offline.");
    assert.strictEqual(editProblemLine(null), "Not saved. Zeke could not save it.");
  });
});

describe("lastEditable", () => {
  it("is the last message the person may edit", () => {
    const messages = [
      { id: "a", canEdit: true },
      { id: "b", canEdit: true },
      { id: "c", canEdit: false },
    ];
    assert.strictEqual(lastEditable(messages)?.id, "b");
    assert.strictEqual(lastEditable([{ id: "c", canEdit: false }]), undefined);
  });
});

describe("editLastOf", () => {
  it("opens the last editable message, unless editing is off or there is none", () => {
    const started: Array<string> = [];
    const start = (messageId: string) => started.push(messageId);
    const messages = [
      { id: "a", canEdit: true },
      { id: "b", canEdit: false },
    ];
    assert.isTrue(editLastOf(messages, null, start));
    assert.isFalse(editLastOf(messages, "You are offline", start));
    assert.isFalse(editLastOf([{ id: "b", canEdit: false }], null, start));
    assert.deepStrictEqual(started, ["a"]);
  });
});
