import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { OpenedPlace } from "../src/index.ts";

describe("OpenedPlace", () => {
  const encode = Schema.encodeUnknownSync(OpenedPlace);
  const where = { accountId: "a", workspaceId: "w" };

  it("crosses to the window as it is, and never without what it opens", () => {
    for (const place of [
      { kind: "doc", docId: "d" },
      { kind: "thread", chatId: "c" },
    ]) {
      expect(encode({ ...where, place })).toEqual({ ...where, place });
    }
    expect(() => encode({ ...where, place: { kind: "doc", chatId: "c" } })).toThrow(/docId/);
  });
});
