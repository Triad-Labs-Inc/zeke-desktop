import { assert, describe, it } from "@effect/vitest";
import {
  liveClientMessageLimit,
  liveTypingExpirySeconds,
  writeLiveClientMessage,
} from "@zeke/shared";
import {
  admitTyping,
  type MessageLimiter,
  messageText,
  readClientMessage,
  stateChangeIntervalMilliseconds,
  typingForwardIntervalMilliseconds,
} from "../src/live/clientMessages.ts";

/** How a room reads an app's raw messages and limits their rate (`clientMessages.ts`). */

const now = 1_800_000_000_000;
const general = "00000000-0000-4000-8000-000000000001";
const secret = "00000000-0000-4000-8000-000000000002";

const raw = writeLiveClientMessage({ _tag: "Typing", channelId: general, typing: true });

describe("messages from an app", () => {
  it(`allows ${liveClientMessageLimit} messages per window and closes on the next`, () => {
    let limiter: MessageLimiter | undefined;
    for (let index = 0; index < liveClientMessageLimit; index += 1) {
      const read = readClientMessage(limiter, raw, now);
      assert.strictEqual(read.verdict.kind, "receive");
      limiter = read.limiter;
    }
    assert.strictEqual(readClientMessage(limiter, raw, now + 1).verdict.kind, "close");
    // A new window starts afresh.
    assert.strictEqual(readClientMessage(limiter, raw, now + 10_000).verdict.kind, "receive");
  });

  it("closes on binary, too long or garbage, and ignores a kind it does not know", () => {
    assert.strictEqual(readClientMessage(undefined, new ArrayBuffer(4), now).verdict.kind, "close");
    assert.strictEqual(readClientMessage(undefined, "x".repeat(1025), now).verdict.kind, "close");
    assert.strictEqual(readClientMessage(undefined, "not json", now).verdict.kind, "close");
    assert.strictEqual(
      readClientMessage(undefined, JSON.stringify({ _tag: "Wave" }), now).verdict.kind,
      "ignore",
    );
    // 400 characters of 3 bytes each are over 1 KiB, 300 are not.
    assert.isUndefined(messageText("€".repeat(400)));
    assert.strictEqual(messageText("€".repeat(300)), "€".repeat(300));
  });
});

describe("state changes", () => {
  const away = writeLiveClientMessage({ _tag: "Away" });
  const active = writeLiveClientMessage({ _tag: "Active" });
  const viewing = writeLiveClientMessage({ _tag: "Viewing", channelId: general });

  it("takes at most one Active or Away, and one Viewing, per interval, and ignores the rest", () => {
    const first = readClientMessage(undefined, away, now);
    assert.strictEqual(first.verdict.kind, "receive");
    // Away and Active share one interval; Viewing has its own.
    const flipped = readClientMessage(first.limiter, active, now + 100);
    assert.strictEqual(flipped.verdict.kind, "ignore");
    const viewed = readClientMessage(flipped.limiter, viewing, now + 200);
    assert.strictEqual(viewed.verdict.kind, "receive");
    const viewedAgain = readClientMessage(viewed.limiter, viewing, now + 300);
    assert.strictEqual(viewedAgain.verdict.kind, "ignore");
    // Once the interval has passed, the app's current state is taken.
    const later = readClientMessage(
      viewedAgain.limiter,
      active,
      now + stateChangeIntervalMilliseconds,
    );
    assert.deepStrictEqual(later.verdict, {
      kind: "receive",
      message: { _tag: "Active" },
      typingAllowed: false,
    });
  });

  it("keeps the intervals across a new message window", () => {
    const first = readClientMessage(undefined, away, now);
    const limiter: MessageLimiter = { ...first.limiter, windowStartedAt: now - 10_000 };
    assert.strictEqual(readClientMessage(limiter, active, now + 100).verdict.kind, "ignore");
  });
});

describe("typing", () => {
  const fresh: MessageLimiter = {
    windowStartedAt: now,
    messagesInWindow: 0,
    typing: new Map(),
    presenceTakenAt: Number.NEGATIVE_INFINITY,
    viewingTakenAt: Number.NEGATIVE_INFINITY,
  };

  it("forwards typing:true at most once per interval per channel", () => {
    const first = readClientMessage(undefined, raw, now);
    assert.deepStrictEqual(first.verdict, {
      kind: "receive",
      message: { _tag: "Typing", channelId: general, typing: true },
      typingAllowed: true,
    });
    const again = readClientMessage(first.limiter, raw, now + 500);
    assert.isTrue(again.verdict.kind === "receive" && !again.verdict.typingAllowed);
    // Another channel has its own interval.
    assert.isTrue(
      admitTyping(again.limiter, { channelId: secret, typing: true }, now + 600).allowed,
    );
    assert.isTrue(
      admitTyping(
        again.limiter,
        { channelId: general, typing: true },
        now + typingForwardIntervalMilliseconds,
      ).allowed,
    );
  });

  it("does not let typing:false reset the interval, so alternating cannot flood", () => {
    let limiter = fresh;
    const forwarded: Array<string> = [];
    // Twenty messages a tenth of a second apart, true and false in turn.
    for (let index = 0; index < 20; index += 1) {
      const isTyping = index % 2 === 0;
      const admitted = admitTyping(
        limiter,
        { channelId: general, typing: isTyping },
        now + index * 100,
      );
      limiter = admitted.limiter;
      if (admitted.allowed) forwarded.push(String(isTyping));
    }
    // Within two seconds: one true, and the false that ends it.
    assert.deepStrictEqual(forwarded, ["true", "false"]);
    const later = admitTyping(
      limiter,
      { channelId: general, typing: true },
      now + typingForwardIntervalMilliseconds,
    );
    assert.isTrue(later.allowed);
  });

  it("forwards typing:false only after a forwarded typing:true", () => {
    assert.isFalse(admitTyping(fresh, { channelId: general, typing: false }, now).allowed);
    const started = admitTyping(fresh, { channelId: general, typing: true }, now);
    const stopped = admitTyping(started.limiter, { channelId: general, typing: false }, now + 10);
    assert.isTrue(stopped.allowed);
    assert.isFalse(
      admitTyping(stopped.limiter, { channelId: general, typing: false }, now + 20).allowed,
    );
  });

  it("forgets a channel once the apps stopped showing its typing, so the map stays small", () => {
    let limiter = fresh;
    for (let index = 0; index < 30; index += 1) {
      limiter = admitTyping(
        limiter,
        { channelId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, typing: true },
        now,
      ).limiter;
    }
    assert.strictEqual(limiter.typing.size, 30);
    const muchLater = admitTyping(
      limiter,
      { channelId: general, typing: true },
      now + liveTypingExpirySeconds * 1000,
    );
    assert.strictEqual(muchLater.limiter.typing.size, 1);
  });
});
