import { assert, describe, it } from "@effect/vitest";
import {
  ChannelArchived,
  ChannelNotFound,
  ConversationPersonGone,
  MessageNotFound,
  type MessageViewEncoded,
  NotSignedIn,
  TooManyReactions,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import {
  classifyReactionFailure,
  dismissReactionFailure,
  finishReaction,
  hasReactionOut,
  keepReactionsOf,
  noReactionFailures,
  noReactionWishes,
  type ReactionState,
  reactionsWithWish,
  retryReaction,
  startReaction,
  withReactionWishesShown,
} from "../src/main/messages/messageReactions.ts";
import { ServerUnreachable } from "../src/main/ServerApi.ts";

/** The rules of the person's reactions (`messageReactions.ts`), as pure functions. */

const key = { accountId: "ada", workspaceId: "w", channelId: "c" };
const other = { accountId: "grace", workspaceId: "w", channelId: "c" };
const empty: ReactionState = { wishes: noReactionWishes, failures: noReactionFailures };

const lauren = { userId: "lauren", name: "Lauren" };

describe("startReaction and finishReaction", () => {
  it("send a press at once, and end it when the answer says it", () => {
    const [request, pressed] = startReaction(empty, key, "m", "👍", true, false);
    assert.deepStrictEqual(request, { key, messageId: "m", emoji: "👍", on: true });
    if (request === undefined) throw new Error("No request");
    assert.isTrue(hasReactionOut(pressed.wishes, key));
    assert.isFalse(hasReactionOut(pressed.wishes, other));
    const [next, done] = finishReaction(pressed, request, { kind: "done" });
    assert.isUndefined(next);
    assert.strictEqual(done.wishes.size, 0);
    assert.strictEqual(done.failures.size, 0);
  });

  it("send nothing for a press that asks for what the server's copy says", () => {
    const [request, state] = startReaction(empty, key, "m", "👍", true, true);
    assert.isUndefined(request);
    assert.strictEqual(state.wishes, empty.wishes);
  });

  it("let a newer press wait behind the one out, then send it, or let it cancel out", () => {
    const [first, pressed] = startReaction(empty, key, "m", "🎉", true, false);
    if (first === undefined) throw new Error("No request");
    // Pressed again: off, shown at once, nothing sent now.
    const [none, again] = startReaction(pressed, key, "m", "🎉", false, false);
    assert.isUndefined(none);
    // The add is answered: the take-back goes next.
    const [second, sending] = finishReaction(again, first, { kind: "done" });
    assert.deepStrictEqual(second, { key, messageId: "m", emoji: "🎉", on: false });
    assert.strictEqual(sending.wishes.size, 1);
    // Pressed on and off again while the first is out: back to what it asks for.
    const [, off] = startReaction(pressed, key, "m", "🎉", false, false);
    const [, back] = startReaction(off, key, "m", "🎉", true, false);
    const [nothing, ended] = finishReaction(back, first, { kind: "done" });
    assert.isUndefined(nothing);
    assert.strictEqual(ended.wishes.size, 0);
  });

  it("show a failure when no newer press waits, and none for a message gone", () => {
    const [first, pressed] = startReaction(empty, key, "m", "🎉", true, false);
    if (first === undefined) throw new Error("No request");
    const [, failed] = finishReaction(pressed, first, { kind: "failed", problem: "offline" });
    assert.deepStrictEqual(
      [...failed.failures.values()].map((failure) => [failure.emoji, failure.on, failure.problem]),
      [["🎉", true, "offline"]],
    );
    assert.strictEqual(failed.wishes.size, 0);
    // Undone meanwhile: the add may have reached the server all the same
    // (a timeout after it arrived), so the take-back still goes; no failure.
    const [, undone] = startReaction(pressed, key, "m", "🎉", false, false);
    const [takeBack, pursued] = finishReaction(undone, first, {
      kind: "failed",
      problem: "offline",
    });
    assert.deepStrictEqual(takeBack, { key, messageId: "m", emoji: "🎉", on: false });
    assert.strictEqual(pursued.failures.size, 0);
    assert.strictEqual(pursued.wishes.size, 1);
    if (takeBack === undefined) throw new Error("No request");
    // That one done: the wish ends; failed too: its failure shows.
    assert.strictEqual(finishReaction(pursued, takeBack, { kind: "done" })[1].wishes.size, 0);
    const [, stillOffline] = finishReaction(pursued, takeBack, {
      kind: "failed",
      problem: "offline",
    });
    assert.deepStrictEqual(
      [...stillOffline.failures.values()].map((failure) => [failure.on, failure.problem]),
      [[false, "offline"]],
    );
    const [, gone] = finishReaction(pressed, first, { kind: "gone" });
    assert.strictEqual(gone.failures.size, 0);
    assert.strictEqual(gone.wishes.size, 0);
    // An answer for a request no longer out changes nothing.
    assert.strictEqual(finishReaction(empty, first, { kind: "done" })[1], empty);
  });

  it("retry a failure as a new press, replace it with a newer press, and dismiss it", () => {
    const [first, pressed] = startReaction(empty, key, "m", "🎉", true, false);
    if (first === undefined) throw new Error("No request");
    const [, failed] = finishReaction(pressed, first, { kind: "failed", problem: "offline" });
    const [again, retried] = retryReaction(failed, key, "m", "🎉", false);
    assert.deepStrictEqual(again, first);
    assert.strictEqual(retried.failures.size, 0);
    // Someone (another computer) added it meanwhile: nothing to send.
    const [nothing] = retryReaction(failed, key, "m", "🎉", true);
    assert.isUndefined(nothing);
    assert.isUndefined(retryReaction(empty, key, "m", "🎉", false)[0]);
    assert.strictEqual(dismissReactionFailure(failed.failures, key, "m", "🎉").size, 0);
    assert.strictEqual(dismissReactionFailure(failed.failures, key, "m", "👍"), failed.failures);
    // Signed out: nothing kept.
    assert.strictEqual(keepReactionsOf(failed, new Set()).failures.size, 0);
    assert.strictEqual(keepReactionsOf(failed, new Set(["ada"])).failures, failed.failures);
  });
});

describe("reactionsWithWish", () => {
  const server = [
    { emoji: "👍", count: 2, reacted: false, people: [lauren] },
    { emoji: "🎉", count: 1, reacted: true, people: [] },
  ];

  it("counts the person's press from the server's own count, never twice", () => {
    assert.deepStrictEqual(reactionsWithWish(server, "👍", true)[0], {
      emoji: "👍",
      count: 3,
      reacted: true,
      people: [lauren],
    });
    // Already so: the very same list.
    assert.strictEqual(reactionsWithWish(server, "🎉", true), server);
    assert.strictEqual(reactionsWithWish(server, "👍", false), server);
    assert.strictEqual(reactionsWithWish(server, "🙏", false), server);
  });

  it("adds a new pill last, and takes away one whose count drops to nothing", () => {
    assert.deepStrictEqual(
      reactionsWithWish(server, "🙏", true).map((reaction) => reaction.emoji),
      ["👍", "🎉", "🙏"],
    );
    assert.deepStrictEqual(
      reactionsWithWish(server, "🎉", false).map((reaction) => reaction.emoji),
      ["👍"],
    );
  });
});

/** A saved message with no reaction, as the window gets it. */
const message = (id: string): MessageViewEncoded => ({
  id,
  sequence: 1,
  position: 1,
  author: null,
  isOwn: false,
  text: "",
  sentAt: "2026-11-30T00:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
});

describe("withReactionWishesShown", () => {
  it("shows the channel's presses on the main list, the thread's parent and its replies", () => {
    const [, pressed] = startReaction(empty, key, "a", "👍", true, false);
    const [, both] = startReaction(pressed, key, "r", "🎉", true, false);
    const [, elsewhere] = startReaction(both, { ...key, channelId: "d" }, "b", "👀", true, false);
    const main = [message("a"), message("b")];
    const parent = message("p");
    const replies = [message("r")];
    const shown = withReactionWishesShown(elsewhere.wishes, key, {
      messages: main,
      parent,
      replies,
    });
    assert.deepStrictEqual(
      shown.messages[0]?.reactions.map((reaction) => reaction.emoji),
      ["👍"],
    );
    assert.strictEqual(shown.messages[1], main[1]);
    assert.strictEqual(shown.parent, parent);
    assert.deepStrictEqual(
      shown.replies[0]?.reactions.map((reaction) => reaction.emoji),
      ["🎉"],
    );
    // No press of the channel: the very same values.
    const untouched = { messages: main, parent, replies };
    assert.strictEqual(withReactionWishesShown(noReactionWishes, key, untouched), untouched);
  });
});

describe("classifyReactionFailure", () => {
  it("names each problem, a message gone, and a place gone", () => {
    assert.deepStrictEqual(classifyReactionFailure(new ServerUnreachable({ reason: "network" })), {
      kind: "failed",
      problem: "offline",
    });
    assert.deepStrictEqual(
      classifyReactionFailure(new ServerUnreachable({ reason: "unexpected-answer" })),
      { kind: "failed", problem: "not-done" },
    );
    assert.deepStrictEqual(classifyReactionFailure(new NotSignedIn({ message: "" })), {
      kind: "sign-in",
    });
    assert.deepStrictEqual(classifyReactionFailure(new MessageNotFound({ message: "" })), {
      kind: "gone",
    });
    assert.deepStrictEqual(classifyReactionFailure(new TooManyReactions({ message: "" })), {
      kind: "failed",
      problem: "too-many",
    });
    assert.deepStrictEqual(classifyReactionFailure(new ChannelArchived({ message: "" })), {
      kind: "failed",
      problem: "not-allowed",
    });
    assert.deepStrictEqual(classifyReactionFailure(new ConversationPersonGone({ message: "" })), {
      kind: "failed",
      problem: "person-left",
    });
    assert.deepStrictEqual(
      classifyReactionFailure(new WorkspaceActionNotAllowed({ message: "" })),
      { kind: "failed", problem: "not-allowed" },
    );
    assert.deepStrictEqual(classifyReactionFailure(new ChannelNotFound({ message: "" })), {
      kind: "place-gone",
    });
  });
});
