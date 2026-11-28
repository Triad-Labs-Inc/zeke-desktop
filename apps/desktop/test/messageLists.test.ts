import type { Message, MessagePage } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  addMessages,
  confirmUpToDate,
  failSend,
  finishNewestLoad,
  finishOlderLoad,
  finishSavedSend,
  finishSavedSendAfterLoad,
  finishSend,
  followChannel,
  forgetChannel,
  forgetWorkspace,
  finishCatchUp,
  keepLatestKnownOf,
  maxCatchUpDistance,
  maxUnsentMessages,
  type MessagesState,
  messagesForView,
  noMessages,
  noteLatestSequence,
  noteLatestSequences,
  refuseToken,
  startCatchUp,
  startCheckForNewer,
  startNewestLoad,
  startOlderLoad,
  startRetry,
  startSend,
} from "../src/main/messages/messageLists.ts";

const general = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  token: "token-1",
  accountChecking: false,
};
const design = { ...general, channelId: "20000000-0000-4000-8000-000000000002" };

const uuid = (sequence: number) => `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;

/** A message of `channelId` at `sequence`, by Grace unless `author` says otherwise. */
const message = (
  sequence: number,
  extra: { channelId?: string; author?: string | null; clientMessageId?: string } = {},
): Message => ({
  _tag: "Message",
  id: uuid(sequence),
  channelId: extra.channelId ?? general.channelId,
  sequence,
  clientMessageId: extra.clientMessageId ?? uuid(sequence + 100_000),
  author:
    extra.author === null
      ? null
      : {
          _tag: "Person",
          userId: extra.author ?? "grace",
          name: extra.author ?? "Grace",
          image: null,
        },
  text: `Message ${sequence}`,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 12, 0, 0) + sequence * 1000),
});

/** Messages `from` to `to`, both included. */
const range = (from: number, to: number, channelId = general.channelId) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index, { channelId }));

const page = (
  messages: ReadonlyArray<Message>,
  latestSequence: number,
  hasMore: boolean,
): MessagePage => ({
  _tag: "MessagePage",
  messages,
  latestSequence,
  hasMore,
});

const sequencesOf = (state: MessagesState) =>
  state.channel?.messages.map((candidate) => candidate.sequence);

/** The state after `general`'s newest page loaded with `loaded`. */
const loadedWith = (loaded: MessagePage, state: MessagesState = noMessages) => {
  const [started, loading] = followChannel(state, general, []);
  return finishNewestLoad(loading, started?.load ?? 0, { kind: "loaded", page: loaded });
};

describe("followChannel", () => {
  it("starts a load for a new channel, none without a token, and none when nothing changed", () => {
    const [started, loading] = followChannel(noMessages, general, []);
    expect(started).toEqual({
      kind: "newest",
      accountId: "ada",
      workspaceId: general.workspaceId,
      channelId: general.channelId,
      token: "token-1",
      load: 1,
    });
    expect(loading.channel?.status).toBe("loading");
    const [again, same] = followChannel(loading, general, []);
    expect(again).toBeUndefined();
    expect(same).toBe(loading);
    const [none, unconfirmed] = followChannel(noMessages, { ...general, token: undefined }, []);
    expect(none).toBeUndefined();
    expect(unconfirmed.channel?.status).toBe("unreachable");
    const [, nothing] = followChannel(noMessages, undefined, []);
    expect(nothing).toBe(noMessages);
  });

  it("drops another channel's messages, and keeps them for the same channel with a new token", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const [, other] = followChannel(loaded, design, []);
    expect(sequencesOf(other)).toEqual([]);
    const [reload, reloading] = followChannel(loaded, { ...general, token: "token-2" }, []);
    expect(reload?.token).toBe("token-2");
    expect(sequencesOf(reloading)).toEqual([1, 2, 3]);
    const [, unconfirmed] = followChannel(loaded, { ...general, token: undefined }, []);
    expect(unconfirmed.channel?.status).toBe("unreachable");
    expect(sequencesOf(unconfirmed)).toEqual([1, 2, 3]);
  });

  it("does not load by itself with a token the server refused", () => {
    const refused = refuseToken(loadedWith(page(range(1, 3), 3, false)), "token-1");
    // The token leaves while the account is checked again, then comes back.
    const [, checking] = followChannel(refused, { ...general, token: undefined }, []);
    const [load, back] = followChannel(checking, general, []);
    expect(load).toBeUndefined();
    expect(back.channel?.status).toBe("unreachable");
    // A load the window asks for still runs, and clears the mark once it works.
    const [asked, asking] = startNewestLoad(back);
    const loaded = finishNewestLoad(asking, asked?.load ?? 0, {
      kind: "loaded",
      page: page(range(1, 3), 3, false),
    });
    expect(loaded.refusedToken).toBeUndefined();
  });
});

describe("opening from the cache", () => {
  it("shows the cached messages at once, then asks for what came after them", () => {
    const [step, opened] = followChannel(noMessages, general, range(5, 7));
    expect(sequencesOf(opened)).toEqual([5, 6, 7]);
    expect(opened.channel?.hasOlder).toBe(true);
    expect(opened.channel?.status).toBe("loading");
    expect(step).toMatchObject({ kind: "after", after: 7, load: 1 });
    const done = finishCatchUp(opened, step?.load ?? 0, {
      kind: "loaded",
      page: page(range(8, 9), 9, false),
    });
    expect(sequencesOf(done)).toEqual([5, 6, 7, 8, 9]);
    expect(done.channel?.status).toBe("loaded");
  });

  it("shows them without a token: loading while the account is checked, then unreachable", () => {
    const offline = { ...general, token: undefined, accountChecking: true };
    const [none, checking] = followChannel(noMessages, offline, range(4, 6));
    expect(none).toBeUndefined();
    expect(checking.channel?.status).toBe("loading");
    expect(sequencesOf(checking)).toEqual([4, 5, 6]);
    const [, unreachable] = followChannel(checking, { ...offline, accountChecking: false }, []);
    expect(unreachable.channel?.status).toBe("unreachable");
    expect(sequencesOf(unreachable)).toEqual([4, 5, 6]);
    // Older messages can still come from the cache: the load runs without a token.
    const [older] = startOlderLoad(unreachable);
    expect(older).toMatchObject({ before: 4, token: undefined });
  });

  it("loads the newest page at once when the channel is known to be far ahead", () => {
    const known = noteLatestSequence(noMessages, general, 10 + maxCatchUpDistance + 1);
    const [step, opened] = followChannel(known, general, range(1, 10));
    expect(step?.kind).toBe("newest");
    const [near] = followChannel(
      noteLatestSequence(noMessages, general, 10 + maxCatchUpDistance),
      general,
      range(1, 10),
    );
    expect(near).toMatchObject({ kind: "after", after: 10 });
    expect(sequencesOf(opened)).toEqual(range(1, 10).map((entry) => entry.sequence));
  });
});

describe("latest sequences", () => {
  it("are kept for every channel, so one opened later knows it is behind", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const noted = noteLatestSequences(loaded, general.accountId, general.workspaceId, [
      { channelId: general.channelId, latestSequence: 5 },
      { channelId: design.channelId, latestSequence: 9 },
    ]);
    const [step] = startCatchUp(noted);
    expect(step).toMatchObject({ kind: "after", after: 3 });
    // Lower numbers change nothing.
    expect(noteLatestSequence(noted, design, 4)).toBe(noted);
    // #design remembers its own number once opened.
    const [, onDesign] = followChannel(noted, design, range(1, 2, design.channelId));
    expect(startCatchUp(onDesign)[0]).toBeUndefined();
    const [opening] = startCheckForNewer({ ...onDesign, channel: undefined });
    expect(opening).toBeUndefined();
    // Gone channels forget their numbers.
    const forgotten = forgetWorkspace(noted, general.accountId, general.workspaceId);
    expect(forgotten.latestKnown.size).toBe(0);
    expect(forgetChannel(noted, design).latestKnown.size).toBe(1);
  });

  it("confirm the channel on screen is up to date after a failure, only when nothing is missing", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const failed = {
      ...loaded,
      channel: loaded.channel && { ...loaded.channel, status: "unreachable" as const },
    };
    expect(confirmUpToDate(failed, general).channel?.status).toBe("loaded");
    const behind = noteLatestSequence(failed, general, 4);
    expect(confirmUpToDate(behind, general)).toBe(behind);
  });
});

describe("finishNewestLoad", () => {
  it("keeps the messages it had when a load fails", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const [started, loading] = startNewestLoad(loaded);
    const failed = finishNewestLoad(loading, started?.load ?? 0, { kind: "failed" });
    expect(failed.channel?.status).toBe("unreachable");
    expect(sequencesOf(failed)).toEqual([1, 2, 3]);
  });

  it("drops a late answer once another channel is on screen", () => {
    const [started, loading] = followChannel(noMessages, general, []);
    const [, other] = followChannel(loading, design, []);
    const late = finishNewestLoad(other, started?.load ?? 0, {
      kind: "loaded",
      page: page(range(1, 3), 3, false),
    });
    expect(late).toBe(other);
  });

  it("merges a page that overlaps or continues the run, and keeps hasOlder", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [overlap, overlapping] = startNewestLoad(loaded);
    const merged = finishNewestLoad(overlapping, overlap?.load ?? 0, {
      kind: "loaded",
      page: page(range(61, 110), 110, true),
    });
    expect(sequencesOf(merged)).toEqual(range(51, 110).map((candidate) => candidate.sequence));
    expect(merged.channel?.hasOlder).toBe(true);
    const [next, continuing] = startNewestLoad(merged);
    const continued = finishNewestLoad(continuing, next?.load ?? 0, {
      kind: "loaded",
      page: page(range(111, 112), 112, true),
    });
    expect(continued.channel?.messages).toHaveLength(62);
  });

  it("replaces the run when the page leaves a gap after it", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const [started, loading] = startNewestLoad(loaded);
    const replaced = finishNewestLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      page: page(range(71, 120), 120, true),
    });
    expect(sequencesOf(replaced)).toEqual(range(71, 120).map((candidate) => candidate.sequence));
    expect(replaced.channel?.hasOlder).toBe(true);
  });

  it("knows a channel with no messages", () => {
    const empty = loadedWith(page([], 0, false));
    expect(empty.channel?.status).toBe("loaded");
    expect(sequencesOf(empty)).toEqual([]);
    expect(empty.channel?.hasOlder).toBe(false);
  });
});

describe("older pages", () => {
  it("prepends the page before the first loaded message, one load at a time", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [started, loading] = startOlderLoad(loaded);
    expect(started?.before).toBe(51);
    expect(loading.channel?.olderStatus).toBe("loading");
    expect(startOlderLoad(loading)[0]).toBeUndefined();
    const older = finishOlderLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      page: page(range(1, 50), 100, false),
    });
    expect(sequencesOf(older)).toEqual(range(1, 100).map((candidate) => candidate.sequence));
    expect(older.channel?.hasOlder).toBe(false);
    expect(older.channel?.olderStatus).toBe("idle");
    expect(startOlderLoad(older)[0]).toBeUndefined();
  });

  it("keeps everything and says failed when the load fails", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [started, loading] = startOlderLoad(loaded);
    const failed = finishOlderLoad(loading, started?.load ?? 0, { kind: "failed" });
    expect(failed.channel?.olderStatus).toBe("failed");
    expect(sequencesOf(failed)).toEqual(sequencesOf(loaded));
    // Try again.
    expect(startOlderLoad(failed)[0]?.before).toBe(51);
  });

  it("drops an older page once a newer page replaced the run", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [older, loadingOlder] = startOlderLoad(loaded);
    const [newest, loadingNewest] = startNewestLoad(loadingOlder);
    const replaced = finishNewestLoad(loadingNewest, newest?.load ?? 0, {
      kind: "loaded",
      page: page(range(201, 250), 250, true),
    });
    const late = finishOlderLoad(replaced, older?.load ?? 0, {
      kind: "loaded",
      page: page(range(1, 50), 250, false),
    });
    expect(late).toBe(replaced);
    expect(late.channel?.olderStatus).toBe("idle");
  });
});

describe("addMessages", () => {
  it("keeps the list ascending and free of duplicates, whatever order they come in", () => {
    const loaded = loadedWith(page(range(3, 5), 5, true));
    const added = addMessages(loaded, general, [message(7), message(6), message(5), message(6)]);
    expect(sequencesOf(added)).toEqual([3, 4, 5, 6, 7]);
  });

  it("leaves out messages older than the run with a gap, and another channel's", () => {
    const loaded = loadedWith(page(range(10, 12), 12, true));
    expect(sequencesOf(addMessages(loaded, general, [message(1)]))).toEqual([10, 11, 12]);
    expect(
      sequencesOf(addMessages(loaded, design, [message(13, { channelId: design.channelId })])),
    ).toEqual([10, 11, 12]);
    expect(
      sequencesOf(addMessages(loaded, general, [message(13, { channelId: design.channelId })])),
    ).toEqual([10, 11, 12]);
  });

  it("knows older messages exist when a send's answer is the first message loaded", () => {
    // The first load failed, so nothing is loaded; then a send's answer
    // brings sequence 60: sequences 1 to 59 exist before it.
    const [started, loading] = followChannel(noMessages, general, []);
    const failed = finishNewestLoad(loading, started?.load ?? 0, { kind: "failed" });
    const sent = addMessages(failed, general, [message(60, { author: "ada" })]);
    expect(sequencesOf(sent)).toEqual([60]);
    expect(sent.channel?.hasOlder).toBe(true);
    expect(startOlderLoad(sent)[0]?.before).toBe(60);
    // The channel's very first message has nothing before it.
    const first = addMessages(failed, general, [message(1, { author: "ada" })]);
    expect(first.channel?.hasOlder).toBe(false);
  });

  it("marks the person's own messages, and keeps an author that no longer exists", () => {
    const loaded = loadedWith(
      page([message(1, { author: "ada" }), message(2, { author: null })], 2, false),
    );
    expect(messagesForView(loaded)?.messages).toEqual([
      {
        id: uuid(1),
        sequence: 1,
        author: { userId: "ada", name: "ada" },
        isOwn: true,
        text: "Message 1",
        sentAt: "2026-11-27T12:00:01.000Z",
      },
      {
        id: uuid(2),
        sequence: 2,
        author: null,
        isOwn: false,
        text: "Message 2",
        sentAt: "2026-11-27T12:00:02.000Z",
      },
    ]);
  });

  it("clears an unsent message the server shows saved, even for a channel not on screen", () => {
    const [send, sending] = startSend(noMessages, design, "Hi", uuid(9));
    const failed = failSend(sending, design, send?.clientMessageId ?? "", "No network.");
    // Someone else's message with the same id clears nothing.
    const others = addMessages(failed, design, [message(1, { clientMessageId: uuid(9) })]);
    expect(others.unsent).toHaveLength(1);
    const saved = addMessages(failed, design, [
      message(1, { author: "ada", clientMessageId: uuid(9), channelId: design.channelId }),
    ]);
    expect(saved.unsent).toEqual([]);
  });
});

describe("unsent messages", () => {
  it("sends one at a time per channel, and a send after a failure is a new message with a new id", () => {
    const loaded = loadedWith(page([], 0, false));
    const [first, sending] = startSend(loaded, general, "Hello", uuid(1));
    expect(first?.clientMessageId).toBe(uuid(1));
    expect(startSend(sending, general, "Other", uuid(2))[0]).toBeUndefined();
    // Another channel may send meanwhile.
    expect(startSend(sending, design, "Other", uuid(2))[0]?.clientMessageId).toBe(uuid(2));
    const failed = failSend(sending, general, uuid(1), "No network.");
    expect(messagesForView(failed)?.unsent).toEqual({
      text: "Hello",
      status: "failed",
      problem: "No network.",
    });
    // Only `startRetry` sends the failed message again with its id: the
    // same text sent again is a new message, and replaces the failed one.
    for (const text of ["Hello", "Hello!"]) {
      const [again, sendingAgain] = startSend(failed, general, text, uuid(3));
      expect(again?.clientMessageId).toBe(uuid(3));
      expect(sendingAgain.unsent.filter((entry) => entry.channelId === general.channelId)).toEqual([
        expect.objectContaining({ clientMessageId: uuid(3), text, status: "sending" }),
      ]);
    }
  });

  it("forgets a send once saved, and ignores an answer for an id no longer unsent", () => {
    const [, sending] = startSend(noMessages, general, "Hello", uuid(1));
    expect(finishSend(sending, general, uuid(1)).unsent).toEqual([]);
    expect(failSend(finishSend(sending, general, uuid(1)), general, uuid(1), "x").unsent).toEqual(
      [],
    );
  });

  it(`keeps at most ${maxUnsentMessages} channels' unsent messages, dropping the oldest`, () => {
    let state = noMessages;
    for (let index = 0; index <= maxUnsentMessages; index += 1) {
      [, state] = startSend(state, { ...general, channelId: uuid(index) }, "Hi", uuid(index));
    }
    expect(state.unsent).toHaveLength(maxUnsentMessages);
    expect(state.unsent[0]?.channelId).toBe(uuid(maxUnsentMessages));
    expect(state.unsent.some((entry) => entry.channelId === uuid(0))).toBe(false);
  });

  it("forgets the unsent messages of a channel or a workspace that is gone", () => {
    let state = noMessages;
    [, state] = startSend(state, general, "A", uuid(1));
    [, state] = startSend(state, design, "B", uuid(2));
    [, state] = startSend(state, { ...general, workspaceId: "other" }, "C", uuid(3));
    expect(forgetChannel(state, general).unsent.map((entry) => entry.text)).toEqual(["C", "B"]);
    expect(
      forgetWorkspace(state, "ada", general.workspaceId).unsent.map((entry) => entry.text),
    ).toEqual(["C"]);
  });
});

describe("startRetry", () => {
  it("sends the failed message again with its own text and id", () => {
    const [, sending] = startSend(loadedWith(page([], 0, false)), general, "Hello", uuid(1));
    const failed = failSend(sending, general, uuid(1), "No network.");
    const [retry, retrying] = startRetry(failed, general);
    expect([retry?.channelId, retry?.clientMessageId, retry?.text]).toEqual([
      general.channelId,
      uuid(1),
      "Hello",
    ]);
    expect(messagesForView(retrying)?.unsent).toEqual({
      text: "Hello",
      status: "sending",
      problem: null,
    });
  });

  it("does nothing when no message failed: none, one being sent, or one a load showed saved", () => {
    const loaded = loadedWith(page([], 0, false));
    expect(startRetry(loaded, general)).toEqual([undefined, loaded]);
    const [, sending] = startSend(loaded, general, "Hello", uuid(1));
    expect(startRetry(sending, general)[0]).toBeUndefined();
    const failed = failSend(sending, general, uuid(1), "No network.");
    // The send was saved after all, and a load found it before the retry came.
    const saved = addMessages(failed, general, [
      message(1, { author: "ada", clientMessageId: uuid(1) }),
    ]);
    expect(startRetry(saved, general)).toEqual([undefined, saved]);
    // Another channel's failed message is not this channel's.
    expect(startRetry(failed, design)[0]).toBeUndefined();
  });
});

/** `general` loaded with messages 1 to 3, and "Hi" being sent with `uuid(1)`. */
const sendingHi = () => {
  const [, sending] = startSend(loadedWith(page(range(1, 3), 3, false)), general, "Hi", uuid(1));
  return sending;
};
/** The server's answer to that send: "Hi" saved at `sequence`. */
const savedSend = (sequence: number) => ({
  ...general,
  clientMessageId: uuid(1),
  message: message(sequence, { author: "ada", clientMessageId: uuid(1) }),
});

describe("finishSavedSend", () => {
  it("shows a message that continues the list at once, and reloads after", () => {
    const [step, next] = finishSavedSend(sendingHi(), savedSend(4));
    expect(step.kind).toBe("shown");
    expect(step.kind === "shown" ? step.reload?.load : undefined).toBe(next.channel?.load);
    expect(sequencesOf(next)).toEqual([1, 2, 3, 4]);
    expect(next.unsent).toEqual([]);
  });

  it("adds the message without a reload once its channel is no longer on screen", () => {
    const [, other] = followChannel(sendingHi(), design, []);
    const [step, next] = finishSavedSend(other, savedSend(4));
    expect(step).toEqual({ kind: "shown", reload: undefined });
    expect(next.unsent).toEqual([]);
  });

  it("loads the newest page first when others posted, keeping the list and the text meanwhile", () => {
    const [step, loading] = finishSavedSend(sendingHi(), savedSend(6));
    expect(step.kind).toBe("loadFirst");
    expect(sequencesOf(loading)).toEqual([1, 2, 3]);
    expect(messagesForView(loading)?.unsent?.status).toBe("sending");
    const load = step.kind === "loadFirst" ? step.load.load : 0;
    const loaded = finishNewestLoad(loading, load, {
      kind: "loaded",
      page: page([...range(1, 5), savedSend(6).message], 6, false),
    });
    const done = finishSavedSendAfterLoad(loaded, savedSend(6), load);
    expect(sequencesOf(done)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(done.unsent).toEqual([]);
  });

  it("adds the message alone when the load it waited for failed", () => {
    const [step, loading] = finishSavedSend(sendingHi(), savedSend(6));
    const load = step.kind === "loadFirst" ? step.load.load : 0;
    const failed = finishNewestLoad(loading, load, { kind: "failed" });
    const done = finishSavedSendAfterLoad(failed, savedSend(6), load);
    expect(sequencesOf(done)).toEqual([6]);
    expect(done.unsent).toEqual([]);
  });

  it("leaves the message to a newer load still out, so the list does not shrink to it", () => {
    const [step, loading] = finishSavedSend(sendingHi(), savedSend(6));
    const load = step.kind === "loadFirst" ? step.load.load : 0;
    // The window gets focus: a newer load supersedes the one the send waits for.
    const [, refreshing] = startNewestLoad(loading);
    const superseded = finishNewestLoad(refreshing, load, {
      kind: "loaded",
      page: page(range(1, 6), 6, false),
    });
    const done = finishSavedSendAfterLoad(superseded, savedSend(6), load);
    expect(sequencesOf(done)).toEqual([1, 2, 3]);
    expect(done.unsent).toEqual([]);
  });
});

describe("messagesForView", () => {
  it("carries no token or load numbers, and is null with no channel on screen", () => {
    const view = messagesForView(loadedWith(page(range(1, 2), 2, false)));
    expect(JSON.stringify(view)).not.toContain("token-1");
    expect(view).not.toHaveProperty("load");
    expect(messagesForView(noMessages)).toBeNull();
  });
});

describe("keepLatestKnownOf", () => {
  it("forgets the latest sequences of accounts that left, and keeps the rest", () => {
    const graceGeneral = { ...general, accountId: "grace" };
    const noted = noteLatestSequence(
      noteLatestSequence(noteLatestSequence(noMessages, general, 5), design, 7),
      graceGeneral,
      9,
    );
    const kept = keepLatestKnownOf(noted, new Set(["ada"]));
    expect([...kept.latestKnown.values()]).toEqual([5, 7]);
    // Nothing to forget: the very same state.
    expect(keepLatestKnownOf(kept, new Set(["ada"]))).toBe(kept);
    // A workspace's channels are forgotten together, and only its own.
    expect([...forgetWorkspace(noted, "ada", general.workspaceId).latestKnown.values()]).toEqual([
      9,
    ]);
  });
});
