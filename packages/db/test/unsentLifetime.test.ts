import { assert, describe, it } from "@effect/vitest";
import { unsentUploadLifetimeHours } from "@zeke/shared/messageFileRules";
import { unsentFileLifetimeHours } from "../src/messageFileRows.ts";

describe("how long an unsent upload lives", () => {
  // The desktop app uploads a draft's file again an hour before the sweep
  // (`uploadRefreshAfterHours`), reading the sweep's age from the shared
  // constant: the two must agree.
  it("is the same for the server's sweep and the desktop app", () => {
    assert.strictEqual(unsentFileLifetimeHours, unsentUploadLifetimeHours);
  });
});
