import { assert, describe, it } from "@effect/vitest";
import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { afterEach } from "vitest";
import { allowSlowConnections } from "../src/main/slowConnections.ts";

/** Reaching a server over a slow network (`slowConnections.ts`). */

const before = getDefaultAutoSelectFamilyAttemptTimeout();
afterEach(() => {
  setDefaultAutoSelectFamilyAttemptTimeout(before);
});

describe("allowSlowConnections", () => {
  it("gives each address of a server two seconds to connect", () => {
    setDefaultAutoSelectFamilyAttemptTimeout(250);
    allowSlowConnections();
    assert.strictEqual(getDefaultAutoSelectFamilyAttemptTimeout(), 2_000);
  });
});
