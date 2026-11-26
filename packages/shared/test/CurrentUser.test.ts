import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { CurrentUser, NotSignedIn, SignInUnavailable } from "../src/index.ts";

describe("CurrentUser", () => {
  const decode = Schema.decodeUnknownEffect(CurrentUser);
  const encode = Schema.encodeEffect(CurrentUser);

  it.effect("decodes the encoded form and encodes it back unchanged", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "CurrentUser",
        id: "user-1",
        name: "Ada Lovelace",
        email: "ada@example.com",
      };
      const user = yield* decode(encoded);
      assert.strictEqual(user.email, "ada@example.com");
      assert.deepStrictEqual(yield* encode(user), encoded);
    }),
  );

  it.effect("rejects a body without an email", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(decode({ _tag: "CurrentUser", id: "user-1", name: "Ada" }));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});

describe("the /api/me error bodies", () => {
  it.effect("encode as their tag and message, and decode back", () =>
    Effect.gen(function* () {
      const notSignedIn = yield* Schema.encodeEffect(NotSignedIn)(
        new NotSignedIn({ message: "Sign in first." }),
      );
      assert.deepStrictEqual(notSignedIn, { _tag: "NotSignedIn", message: "Sign in first." });

      // As the desktop app gets it: JSON of unknown shape.
      const body: unknown = { _tag: "SignInUnavailable", message: "Not here." };
      const unavailable = yield* Schema.decodeUnknownEffect(SignInUnavailable)(body);
      assert.instanceOf(unavailable, SignInUnavailable);
      assert.strictEqual(unavailable.message, "Not here.");
    }),
  );

  it.effect("tell the two errors apart by their tag", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Schema.decodeUnknownEffect(NotSignedIn)({ _tag: "SignInUnavailable", message: "x" }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }),
  );
});
