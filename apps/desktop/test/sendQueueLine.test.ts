import type { ChannelMessagesViewEncoded, UnsentMessageView } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { messagesCount } from "@zeke/shared/unsentMessages";
import {
  queueFullLine,
  sendQueueLine,
  unsentCountOf,
  unsentWarning,
  waitingCountOf,
} from "../src/renderer/lib/sendQueueLine.ts";

const row = (
  clientMessageId: string,
  text: string,
  status: UnsentMessageView["status"] = "waiting",
): UnsentMessageView => ({
  clientMessageId,
  text,
  status,
  problem: status === "not-sent" ? "Zeke could not send it." : null,
  canDelete: status === "not-sent",
  canTryAgain: status === "not-sent",
  authorName: "Ada Lovelace",
  reply: null,
});

const channelView = (
  unsent: ReadonlyArray<UnsentMessageView>,
  sendQueueStatus: ChannelMessagesViewEncoded["sendQueueStatus"] = "idle",
): ChannelMessagesViewEncoded => ({
  accountId: "ada",
  workspaceId: "engine",
  channelId: "general",
  status: "loaded",
  messages: [],
  hasOlder: false,
  olderStatus: "idle",
  unsent,
  unsentReplies: [],
  thread: null,
  sendQueueStatus,
  queueFull: null,
  savedOnComputer: true,
  edits: [],
  deletes: [],
  editAvailability: "available",
  moderates: false,
  reactionFailures: [],
});

const count = (channelId: string, waiting: number, notSent = 0, accountId = "ada") => ({
  accountId,
  workspaceId: "engine",
  channelId,
  waiting,
  notSent,
  gone: 0,
});

const textOf = (...args: Parameters<typeof sendQueueLine>) => sendQueueLine(...args)?.text;

describe("the line about the send queue", () => {
  it("says nothing while the account can send, even while a message is being sent", () => {
    expect(sendQueueLine(channelView([row("a", "Hi")]), [])).toBeNull();
    expect(sendQueueLine(channelView([row("a", "Hi", "sending")]), [])).toBeNull();
  });

  it("says the app is offline and how many wait, here and in other channels", () => {
    const one = channelView([row("a", "Hi")], "offline");
    expect(sendQueueLine(one, [count("general", 1)])).toEqual({
      kind: "offline",
      text: "You are offline. 1 message is waiting to send.",
    });
    const two = channelView(
      [row("a", "Hi"), row("b", "Ho"), row("c", "No", "not-sent")],
      "offline",
    );
    expect(textOf(two, [count("general", 2, 1)])).toBe(
      "You are offline. 2 messages are waiting to send.",
    );
    expect(textOf(two, [count("general", 2, 1), count("design", 3)])).toBe(
      "You are offline. 2 messages here and 3 in other channels are waiting to send.",
    );
    expect(textOf(one, [count("general", 1), count("design", 1)])).toBe(
      "You are offline. 1 message here and 1 in another channel are waiting to send.",
    );
    const none = channelView([], "offline");
    expect(textOf(none, [count("design", 1)])).toBe(
      "You are offline. 1 message in another channel is waiting to send.",
    );
    expect(textOf(none, [count("design", 3)])).toBe(
      "You are offline. 3 messages in other channels are waiting to send.",
    );
    // Offline with nothing waiting: no line (the list says what may be missing).
    expect(sendQueueLine(none, [count("design", 0, 2), count("x", 4, 0, "grace")])).toBeNull();
  });

  it("counts the replies waiting in the channel's threads, each once", () => {
    const alsoSent = {
      ...row("r1", "Also in the channel"),
      reply: {
        parentMessageId: "m-1",
        parentExcerpt: "Ship it?",
        parentExcerptCut: false,
        alsoInChannel: true,
      },
    };
    const view = {
      ...channelView([row("a", "Hi"), alsoSent], "offline"),
      // The reply sent with "Also send to" is counted here, with a plain one.
      unsentReplies: [
        { parentMessageId: "m-1", waiting: 2, notSent: 1 },
        { parentMessageId: "m-2", waiting: 1, notSent: 0 },
      ],
    };
    expect(textOf(view, [count("general", 4, 1)])).toBe(
      "You are offline. 4 messages are waiting to send.",
    );
  });

  it("says when the sign-in is being checked", () => {
    expect(sendQueueLine(channelView([row("a", "Hi")], "unconfirmed"), [])).toEqual({
      kind: "unconfirmed",
      text: "Zeke is checking your sign-in. 1 message is waiting to send.",
    });
  });

  it("says when Zeke is still reading the unsent messages on this computer", () => {
    expect(sendQueueLine(channelView([row("a", "Hi")], "reading"), [])).toEqual({
      kind: "reading",
      text: "Zeke is reading your unsent messages. 1 message is waiting to send.",
    });
  });

  it("says first that messages are not saved on this computer", () => {
    const view = { ...channelView([row("a", "Hi")], "offline"), savedOnComputer: false };
    expect(sendQueueLine(view, [])).toEqual({
      kind: "not-saved",
      text: "Zeke could not save your unsent messages on this computer yet. Keep Zeke open until they send.",
    });
  });

  it("says messages wait, without promising they send, while Zeke can neither read nor save them", () => {
    const view = { ...channelView([row("a", "Hi")], "reading"), savedOnComputer: false };
    expect(sendQueueLine(view, [])).toEqual({
      kind: "not-saved",
      text: "Zeke cannot read or save unsent messages on this computer right now, so messages wait until it can. Keep Zeke open.",
    });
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

  it("counts only the waiting messages as what sends after a new sign-in", () => {
    const counts = [count("general", 1, 2), count("design", 2), count("x", 4, 0, "grace")];
    expect(waitingCountOf(counts, "ada")).toBe(3);
    expect(waitingCountOf(counts, "nobody")).toBe(0);
  });

  it("says why Send is off at a cap of the queue", () => {
    expect(queueFullLine({ scope: "channel", count: 100 })).toBe(
      "100 messages in this channel have not been sent yet. Wait for them to send, or delete some that were not sent.",
    );
    expect(queueFullLine({ scope: "channel", count: 100 }, true)).toBe(
      "100 messages in this conversation have not been sent yet. Wait for them to send, or delete some that were not sent.",
    );
    expect(queueFullLine({ scope: "account", count: 500 })).toBe(
      "500 of your messages have not been sent yet. Wait for them to send, or delete some that were not sent.",
    );
  });

  it("words a count of messages the same way everywhere", () => {
    expect(messagesCount(1)).toBe("1 message");
    expect(messagesCount(0)).toBe("0 messages");
    expect(messagesCount(12)).toBe("12 messages");
  });
});
