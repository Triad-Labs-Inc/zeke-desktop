import { assert, describe, it } from "@effect/vitest";
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { RpcCallError } from "alchemy/Rpc";
import { Effect, Logger } from "effect";
import { isMissingRoomMethod, roomsFromNamespace } from "../src/live/cloudflareRooms.ts";
import type Room from "../src/live/Room.ts";

/** What Alchemy's bridge throws for a method an older room does not have. */
const bridgeMissing = new Error('Method "admitReaction" not found on Durable Object');
/** What workerd throws for a method a class without the bridge does not have. */
const workerdMissing = new TypeError(
  'The RPC receiver does not implement the method "admitReaction".',
);

/** The rooms over a namespace whose every room answers `admitReaction` with `answer`. */
const roomsAnswering = (answer: Effect.Effect<boolean, unknown>) => {
  const namespace = { getByName: () => ({ admitReaction: () => answer }) };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fake with only the one method used
  return roomsFromNamespace(namespace as unknown as Cloudflare.DurableObject<Room>);
};

const admitWithLogs = (answer: Effect.Effect<boolean, unknown>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push(JSON.stringify(message));
    });
    const admitted = yield* roomsAnswering(answer)
      .admitReaction("workspace-id", "user-id")
      .pipe(Effect.provide(Logger.layer([logger])));
    return { admitted, logs: lines.join("\n") };
  });

describe("a room's missing method", () => {
  it("is told apart only by the stub's error for that method", () => {
    const missing = isMissingRoomMethod("admitReaction");
    assert.isTrue(missing(new RpcCallError({ method: "admitReaction", cause: bridgeMissing })));
    assert.isTrue(missing(new RpcCallError({ method: "admitReaction", cause: workerdMissing })));
    // Another method, an overload, a timeout or a bare error is not this case.
    assert.isFalse(missing(new RpcCallError({ method: "check", cause: bridgeMissing })));
    assert.isFalse(
      missing(
        new RpcCallError({
          method: "admitReaction",
          cause: new Error("Durable Object is overloaded. Too many requests queued."),
        }),
      ),
    );
    assert.isFalse(missing(new RpcCallError({ method: "admitReaction", cause: "timed out" })));
    assert.isFalse(missing(bridgeMissing));
    assert.isFalse(missing(undefined));
  });
});

/** The rooms over a namespace whose every room answers `admitSlackReads` with `answer`. */
const admitReads = (answer: Effect.Effect<boolean, unknown>) =>
  Effect.gen(function* () {
    const namespace = { getByName: () => ({ admitSlackReads: () => answer }) };
    const rooms = roomsFromNamespace(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fake with only the one method used
      namespace as unknown as Cloudflare.DurableObject<Room>,
    );
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push(JSON.stringify(message));
    });
    const admitted = yield* rooms
      .admitSlackReads("workspace-id", "user-id")
      .pipe(Effect.provide(Logger.layer([logger])));
    return { admitted, logs: lines.join("\n") };
  });
const missingIn = (cause: Error) =>
  new RpcCallError({
    method: "admitSlackReads",
    cause: new Error(cause.message.replaceAll("admitReaction", "admitSlackReads")),
  });

describe("counting an ask of reads from Slack through the rooms' namespace", () => {
  it.effect("admits the ask when the room runs code from before the limit", () =>
    Effect.gen(function* () {
      for (const cause of [bridgeMissing, workerdMissing]) {
        const { admitted, logs } = yield* admitReads(Effect.fail(missingIn(cause)));
        assert.isTrue(admitted);
        assert.include(
          logs,
          "A room cannot count asks of reads from Slack yet: it runs older code.",
        );
        assert.notInclude(logs, "workspace-id");
      }
    }),
  );

  it.effect("refuses the ask when the room fails otherwise, or misses another method", () =>
    Effect.gen(function* () {
      const overloaded = yield* admitReads(
        Effect.fail(
          new RpcCallError({
            method: "admitSlackReads",
            cause: new Error("Durable Object is overloaded. Too many requests queued."),
          }),
        ),
      );
      assert.isFalse(overloaded.admitted);
      assert.include(overloaded.logs, "Asking a room to count an ask of reads from Slack failed.");
      const otherMethod = yield* admitReads(
        Effect.fail(new RpcCallError({ method: "admitReaction", cause: bridgeMissing })),
      );
      assert.isFalse(otherMethod.admitted);
    }),
  );
});

describe("counting a reaction through the rooms' namespace", () => {
  it.effect("admits a reaction when the room runs code from before the limit", () =>
    Effect.gen(function* () {
      for (const cause of [bridgeMissing, workerdMissing]) {
        const { admitted, logs } = yield* admitWithLogs(
          Effect.fail(new RpcCallError({ method: "admitReaction", cause })),
        );
        assert.isTrue(admitted);
        assert.include(logs, "A room cannot count reactions yet: it runs older code.");
        assert.notInclude(logs, "workspace-id");
      }
    }),
  );

  it.effect("refuses a reaction when the room is overloaded or fails otherwise", () =>
    Effect.gen(function* () {
      const overloaded = yield* admitWithLogs(
        Effect.fail(
          new RpcCallError({
            method: "admitReaction",
            cause: new Error("Durable Object is overloaded. Too many requests queued."),
          }),
        ),
      );
      assert.isFalse(overloaded.admitted);
      assert.include(overloaded.logs, "Asking a room to count a reaction failed.");
      assert.notInclude(overloaded.logs, "overloaded");
    }),
  );

  it.effect("passes on the room's own answer", () =>
    Effect.gen(function* () {
      assert.isFalse((yield* admitWithLogs(Effect.succeed(false))).admitted);
      assert.isTrue((yield* admitWithLogs(Effect.succeed(true))).admitted);
    }),
  );
});

/** The rooms over a namespace whose every room answers `admitEmailInvites` with `answer`. */
const admitEmail = (answer: Effect.Effect<boolean, unknown>) =>
  Effect.gen(function* () {
    const namespace = { getByName: () => ({ admitEmailInvites: () => answer }) };
    const rooms = roomsFromNamespace(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fake with only the one method used
      namespace as unknown as Cloudflare.DurableObject<Room>,
    );
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push(JSON.stringify(message));
    });
    const admitted = yield* rooms
      .admitEmailInvites("workspace-id", 5)
      .pipe(Effect.provide(Logger.layer([logger])));
    return { admitted, logs: lines.join("\n") };
  });

describe("counting email invites through the rooms' namespace", () => {
  it.effect("admits email invites when the room runs code from before the limit", () =>
    Effect.gen(function* () {
      for (const cause of [bridgeMissing, workerdMissing]) {
        const missing = new RpcCallError({
          method: "admitEmailInvites",
          cause: new Error(cause.message.replaceAll("admitReaction", "admitEmailInvites")),
        });
        const { admitted, logs } = yield* admitEmail(Effect.fail(missing));
        assert.isTrue(admitted);
        assert.include(logs, "A room cannot count email invites yet: it runs older code.");
        assert.notInclude(logs, "workspace-id");
      }
    }),
  );

  it.effect("refuses email invites when the room is overloaded or fails otherwise", () =>
    Effect.gen(function* () {
      const overloaded = yield* admitEmail(
        Effect.fail(
          new RpcCallError({
            method: "admitEmailInvites",
            cause: new Error("Durable Object is overloaded. Too many requests queued."),
          }),
        ),
      );
      assert.isFalse(overloaded.admitted);
      assert.include(overloaded.logs, "Asking a room to count email invites failed.");
    }),
  );
});
