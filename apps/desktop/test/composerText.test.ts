import type { ChannelMessagesViewEncoded, UnsentMessageView } from "@zeke/shared";
import { maxUnsentPerAccount, maxUnsentPerChannel } from "@zeke/shared/unsentMessages";
import { describe, expect, it } from "vitest";
import {
  answered,
  handOver,
  isQueued,
  queueCap,
  shownText,
  startComposer,
  typeText,
} from "../src/renderer/lib/composerText.ts";
import { outboxLine, unsentCountOf, unsentWarning } from "../src/renderer/lib/outboxLine.ts";

const row = (
  clientMessageId: string,
  text: string,
  status: UnsentMessageView["status"] = "waiting",
): UnsentMessageView => ({
  clientMessageId,
  text,
  status,
  problem: status === "not-sent" ? "Zeke could not send it." : null,
  authorName: "Ada Lovelace",
});

const channelView = (
  unsent: ReadonlyArray<UnsentMessageView>,
  outbox: ChannelMessagesViewEncoded["outbox"] = "idle",
): ChannelMessagesViewEncoded => ({
  accountId: "ada",
  workspaceId: "engine",
  channelId: "general",
  status: "loaded",
  messages: [],
  hasOlder: false,
  olderStatus: "idle",
  unsent,
  outbox,
});

const count = (channelId: string, waiting: number, notSent = 0, accountId = "ada") => ({
  accountId,
  workspaceId: "engine",
  channelId,
  waiting,
  notSent,
});

describe("the text box", () => {
  it("shows the text read-only while the call is out, then empties once it is queued", () => {
    const typed = typeText(startComposer(""), "Hello");
    const handed = handOver(typed, "Hello");
    expect(shownText(handed)).toBe("Hello");
    const before = [] as const;
    const answer = channelView([row("a", "Hello")]);
    expect(isQueued("Hello", before, answer)).toBe(true);
    expect(answered(handed, true)).toEqual({ text: "", handedOver: null });
  });

  it("keeps the text when the main process did not answer, or did not queue it", () => {
    const handed = handOver(typeText(startComposer(""), "Hello"), "Hello");
    expect(isQueued("Hello", [], undefined)).toBe(false);
    // Refused at a cap: the answer holds no new message.
    expect(isQueued("Hello", ["a"], channelView([row("a", "Hello")]))).toBe(false);
    expect(answered(handed, false)).toEqual({ text: "Hello", handedOver: null });
  });

  it("opens with the channel's draft", () => {
    expect(shownText(startComposer("Half a thought"))).toBe("Half a thought");
  });

  it(`stops at ${maxUnsentPerChannel} unsent messages in a channel, or ${maxUnsentPerAccount} in an account`, () => {
    const full = channelView(
      Array.from({ length: maxUnsentPerChannel }, (_, index) => row(String(index), "Hi")),
    );
    expect(queueCap(full, [])).toEqual({ kind: "channel", count: maxUnsentPerChannel });
    expect(queueCap(channelView([row("a", "Hi")]), [count("other", maxUnsentPerAccount)])).toEqual({
      kind: "account",
      count: maxUnsentPerAccount,
    });
    // Another account's messages do not count.
    expect(
      queueCap(channelView([]), [count("other", maxUnsentPerAccount, 0, "grace")]),
    ).toBeUndefined();
  });
});

describe("the line about sending", () => {
  it("says nothing while all is well, and counts what is being sent", () => {
    expect(outboxLine(channelView([row("a", "Hi")]), [])).toBeNull();
    expect(outboxLine(channelView([row("a", "Hi", "sending")], "sending"), [])).toBe(
      "Sending 1 message…",
    );
    expect(
      outboxLine(channelView([row("a", "Hi", "sending"), row("b", "Ho")], "sending"), []),
    ).toBe("Sending 2 messages…");
  });

  it("says the app is offline and how many wait, here and in other channels", () => {
    const one = channelView([row("a", "Hi")], "offline");
    expect(outboxLine(one, [count("general", 1)])).toBe(
      "You are offline. 1 message is waiting to send.",
    );
    const two = channelView(
      [row("a", "Hi"), row("b", "Ho"), row("c", "No", "not-sent")],
      "offline",
    );
    expect(outboxLine(two, [count("general", 2, 1)])).toBe(
      "You are offline. 2 messages are waiting to send.",
    );
    expect(outboxLine(two, [count("general", 2, 1), count("design", 3)])).toBe(
      "You are offline. 2 messages here and 3 in other channels are waiting to send.",
    );
    const none = channelView([], "offline");
    expect(outboxLine(none, [count("design", 1)])).toBe(
      "You are offline. 1 message in another channel is waiting to send.",
    );
    expect(outboxLine(none, [count("design", 3)])).toBe(
      "You are offline. 3 messages in other channels are waiting to send.",
    );
    // Offline with nothing waiting: no line (the list says what may be missing).
    expect(outboxLine(none, [count("design", 0, 2), count("x", 4, 0, "grace")])).toBeNull();
  });

  it("counts what signing out or leaving would delete, and words the warning", () => {
    const counts = [count("general", 1, 1), count("design", 2), count("x", 4, 0, "grace")];
    expect(unsentCountOf(counts, "ada")).toBe(4);
    expect(unsentCountOf(counts, "ada", "engine", "design")).toBe(2);
    expect(unsentCountOf(counts, "nobody")).toBe(0);
    expect(unsentWarning(2, "Signing out")).toBe(
      "2 messages have not been sent. Signing out deletes them.",
    );
    expect(unsentWarning(1, "Leaving")).toBe("1 message has not been sent. Leaving deletes it.");
  });
});
