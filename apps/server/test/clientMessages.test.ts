import { assert, describe, it } from "@effect/vitest";
import {
  liveClientMessageLimit,
  liveTypingExpirySeconds,
  writeLiveClientMessage,
} from "@zeke/shared";
import {
  admitTyping,
  isTypingMessage,
  type MessageLimiter,
  messageText,
  readClientMessage,
  stateChangeIntervalMilliseconds,
  typingForwardIntervalMilliseconds,
  typingNotice,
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
      admitTyping(again.limiter, { _tag: "Typing", channelId: secret, typing: true }, now + 600)
        .allowed,
    );
    assert.isTrue(
      admitTyping(
        again.limiter,
        { _tag: "Typing", channelId: general, typing: true },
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
        { _tag: "Typing", channelId: general, typing: isTyping },
        now + index * 100,
      );
      limiter = admitted.limiter;
      if (admitted.allowed) forwarded.push(String(isTyping));
    }
    // Within two seconds: one true, and the false that ends it.
    assert.deepStrictEqual(forwarded, ["true", "false"]);
    const later = admitTyping(
      limiter,
      { _tag: "Typing", channelId: general, typing: true },
      now + typingForwardIntervalMilliseconds,
    );
    assert.isTrue(later.allowed);
  });

  it("forwards typing:false only after a forwarded typing:true", () => {
    assert.isFalse(
      admitTyping(fresh, { _tag: "Typing", channelId: general, typing: false }, now).allowed,
    );
    const started = admitTyping(fresh, { _tag: "Typing", channelId: general, typing: true }, now);
    const stopped = admitTyping(
      started.limiter,
      { _tag: "Typing", channelId: general, typing: false },
      now + 10,
    );
    assert.isTrue(stopped.allowed);
    assert.isFalse(
      admitTyping(stopped.limiter, { _tag: "Typing", channelId: general, typing: false }, now + 20)
        .allowed,
    );
  });

  it("forgets a channel once the apps stopped showing its typing, so the map stays small", () => {
    let limiter = fresh;
    for (let index = 0; index < 30; index += 1) {
      limiter = admitTyping(
        limiter,
        {
          _tag: "Typing",
          channelId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          typing: true,
        },
        now,
      ).limiter;
    }
    assert.strictEqual(limiter.typing.size, 30);
    const muchLater = admitTyping(
      limiter,
      { _tag: "Typing", channelId: general, typing: true },
      now + liveTypingExpirySeconds * 1000,
    );
    assert.strictEqual(muchLater.limiter.typing.size, 1);
  });
});

const parent = "00000000-0000-4000-8000-0000000000a1";
const otherParent = "00000000-0000-4000-8000-0000000000a2";
const threadTyping = (parentMessageId: string, typing: boolean) =>
  ({ _tag: "ThreadTyping", channelId: general, parentMessageId, typing }) as const;
const channelTyping = (typing: boolean) =>
  ({ _tag: "Typing", channelId: general, typing }) as const;

describe("typing in a thread", () => {
  it("is read as a typing message of its own kind, with no text field", () => {
    const read = readClientMessage(
      undefined,
      writeLiveClientMessage(threadTyping(parent, true)),
      now,
    );
    assert.deepStrictEqual(read.verdict, {
      kind: "receive",
      message: threadTyping(parent, true),
      typingAllowed: true,
    });
    assert.deepStrictEqual(typingNotice(threadTyping(parent, true), "ada"), {
      _tag: "ThreadTyping",
      channelId: general,
      parentMessageId: parent,
      userId: "ada",
      typing: true,
    });
    // A field the app adds never reaches the notice.
    const withText = readClientMessage(
      undefined,
      JSON.stringify({ ...threadTyping(parent, true), text: "secret draft" }),
      now,
    );
    assert.isTrue(withText.verdict.kind === "receive");
    if (withText.verdict.kind === "receive" && isTypingMessage(withText.verdict.message)) {
      assert.notProperty(typingNotice(withText.verdict.message, "ada"), "text");
    }
  });

  it("is throttled per thread, apart from the channel and from another thread", () => {
    let limiter = readClientMessage(undefined, raw, now).limiter;
    const admit = (message: Parameters<typeof admitTyping>[1], at: number) => {
      const admitted = admitTyping(limiter, message, at);
      limiter = admitted.limiter;
      return admitted.allowed;
    };
    assert.isTrue(admit(threadTyping(parent, true), now + 10));
    assert.isFalse(admit(threadTyping(parent, true), now + 500));
    assert.isTrue(admit(threadTyping(otherParent, true), now + 600));
    // The channel's own typing was forwarded at `now`: still held back by its own interval.
    assert.isFalse(admit(channelTyping(true), now + 700));
    assert.isTrue(admit(channelTyping(true), now + typingForwardIntervalMilliseconds));
    assert.isTrue(admit(threadTyping(parent, true), now + 10 + typingForwardIntervalMilliseconds));
  });

  it("forwards typing:false only after a forwarded typing:true in that thread", () => {
    const fresh: MessageLimiter = {
      windowStartedAt: now,
      messagesInWindow: 0,
      typing: new Map(),
      presenceTakenAt: Number.NEGATIVE_INFINITY,
      viewingTakenAt: Number.NEGATIVE_INFINITY,
    };
    assert.isFalse(admitTyping(fresh, threadTyping(parent, false), now).allowed);
    // The channel's true does not let the thread's false through, nor the other way round.
    const inChannel = admitTyping(fresh, channelTyping(true), now);
    assert.isFalse(admitTyping(inChannel.limiter, threadTyping(parent, false), now).allowed);
    const started = admitTyping(fresh, threadTyping(parent, true), now);
    assert.isFalse(admitTyping(started.limiter, threadTyping(otherParent, false), now).allowed);
    assert.isFalse(admitTyping(started.limiter, channelTyping(false), now + 1).allowed);
    const stopped = admitTyping(started.limiter, threadTyping(parent, false), now + 10);
    assert.isTrue(stopped.allowed);
    assert.isFalse(admitTyping(stopped.limiter, threadTyping(parent, false), now + 20).allowed);
  });

  it("is forgotten like channel typing, so the map stays small", () => {
    let limiter = readClientMessage(undefined, raw, now).limiter;
    for (let index = 0; index < 30; index += 1) {
      limiter = admitTyping(
        limiter,
        threadTyping(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, true),
        now,
      ).limiter;
    }
    assert.strictEqual(limiter.typing.size, 31);
    const muchLater = admitTyping(
      limiter,
      threadTyping(parent, true),
      now + liveTypingExpirySeconds * 1000,
    );
    assert.strictEqual(muchLater.limiter.typing.size, 1);
  });
});
