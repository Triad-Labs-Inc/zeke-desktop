import { assert, describe, it } from "@effect/vitest";
import {
  editBlockedReason,
  editHint,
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

describe("editHint", () => {
  it("mentions deleting only once an empty save asks to delete", () => {
    assert.strictEqual(editHint(false), "Enter saves. Esc cancels.");
    assert.strictEqual(
      editHint(true),
      "Enter saves. Esc cancels. Saving it empty asks to delete it.",
    );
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
