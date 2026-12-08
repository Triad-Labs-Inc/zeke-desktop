import { assert, describe, it } from "@effect/vitest";
import {
  editBlockedReason,
  editLastOf,
  editOffIn,
  editProblemLine,
  editsById,
  lastEditable,
  shownEditOf,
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

describe("editOffIn", () => {
  it("keeps the list's reason, else turns Edit off in an archived channel", () => {
    assert.strictEqual(editOffIn({ archivedAt: null }, null), null);
    assert.strictEqual(editOffIn({}, null), null);
    assert.strictEqual(
      editOffIn({ archivedAt: "2026-12-01T10:00:00.000Z" }, null),
      "This channel is archived",
    );
    assert.strictEqual(
      editOffIn({ archivedAt: "2026-12-01T10:00:00.000Z" }, "You are offline"),
      "You are offline",
    );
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
    assert.isTrue(editLastOf(messages, [], [], null, start));
    assert.isFalse(editLastOf(messages, [], [], "You are offline", start));
    assert.isFalse(editLastOf([{ id: "b", canEdit: false }], [], [], null, start));
    assert.deepStrictEqual(started, ["a"]);
  });

  it("does nothing while the person's newest message is one the server has not saved", () => {
    const started: Array<string> = [];
    const start = (messageId: string) => started.push(messageId);
    assert.isFalse(
      editLastOf([{ id: "a", canEdit: true }], [{ clientMessageId: "q-1" }], [], null, start),
    );
    assert.deepStrictEqual(started, []);
  });

  it("skips a message with a delete out or failed", () => {
    const started: Array<string> = [];
    const start = (messageId: string) => started.push(messageId);
    const messages = [
      { id: "a", canEdit: true },
      { id: "b", canEdit: true },
    ];
    const deleting = [{ messageId: "b", status: "deleting" }];
    assert.isTrue(editLastOf(messages, [], deleting, null, start));
    const failed = [{ messageId: "b", status: "failed" }];
    assert.isTrue(editLastOf(messages, [], failed, null, start));
    assert.isFalse(editLastOf([messages[1]!], [], failed, null, start));
    // Cancelled, the delete is gone and Edit is back.
    assert.isTrue(editLastOf(messages, [], [], null, start));
    assert.deepStrictEqual(started, ["a", "a", "b"]);
  });
});

describe("shownEditOf", () => {
  const message = { id: "m-1", text: "Lunch at noon" };
  const justSaved = new Map([
    ["m-1", { messageId: "m-1", text: "Lunch at noon today", savedText: "Lunch at noon" }],
  ]);

  it("shows an edit just saved as saving, while nothing newer says otherwise", () => {
    assert.deepStrictEqual(shownEditOf(message, editsById([]), justSaved), {
      text: "Lunch at noon today",
      status: "saving",
      problem: null,
    });
    assert.strictEqual(shownEditOf(message, editsById([]), new Map()), undefined);
  });

  it("takes the view's edit first, and a newer saved text over the edit just saved", () => {
    const failed = {
      messageId: "m-1",
      text: "Lunch at noon today",
      status: "failed",
      problem: "offline",
    } as const;
    assert.strictEqual(shownEditOf(message, editsById([failed]), justSaved), failed);
    assert.strictEqual(
      shownEditOf({ ...message, text: "Lunch at one" }, editsById([]), justSaved),
      undefined,
    );
  });
});
