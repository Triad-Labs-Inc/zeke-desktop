import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { generateInviteCode, hashInviteCode, inviteLink } from "../src/inviteCodes.ts";

describe("invite codes", () => {
  it.effect("are 32 random bytes as base64url, different every time", () =>
    Effect.gen(function* () {
      const codes = new Set<string>();
      for (let index = 0; index < 50; index += 1) {
        const code = yield* generateInviteCode;
        assert.match(code, /^[A-Za-z0-9_-]{43}$/);
        assert.strictEqual(Buffer.from(code, "base64url").length, 32);
        codes.add(code);
      }
      assert.strictEqual(codes.size, 50);
    }),
  );

  it.effect("are stored as their SHA-256, base64url, never as themselves", () =>
    Effect.gen(function* () {
      const code = yield* generateInviteCode;
      const hash = yield* hashInviteCode(code);
      assert.strictEqual(hash, createHash("sha256").update(code).digest("base64url"));
      assert.notStrictEqual(hash, code);
    }),
  );

  it("are shared in the fragment of the invite page's link", () => {
    assert.strictEqual(
      inviteLink("https://zeke-test.trycloudflare.com", "abc"),
      "https://zeke-test.trycloudflare.com/invite#abc",
    );
  });
});
