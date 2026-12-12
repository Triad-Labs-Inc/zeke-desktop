import { assert, describe, it } from "vitest";
import { docSyncNotices, docSyncNoticesFor } from "../src/docNotices.ts";

describe("docSyncNotices", () => {
  it("keeps the desktop's wording for a computer", () => {
    assert.strictEqual(docSyncNoticesFor("computer"), docSyncNotices);
    assert.strictEqual(
      docSyncNotices.readOnly,
      "You can only view this doc now. Your unsent edits are kept on this computer.",
    );
  });

  it("names the phone, and changes nothing else, for a phone", () => {
    const phone = docSyncNoticesFor("phone");
    assert.strictEqual(
      phone.readOnly,
      "You can only view this doc now. Your unsent edits are kept on this phone.",
    );
    assert.deepStrictEqual({ ...phone, readOnly: docSyncNotices.readOnly }, { ...docSyncNotices });
  });

  it("never names a computer in a phone's sentences", () => {
    for (const sentence of Object.values(docSyncNoticesFor("phone"))) {
      assert.notInclude(sentence, "computer");
    }
  });
});
