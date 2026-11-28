import type { Message, MessagePage } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import type { MessageStretch } from "../src/main/cache/messageRuns.ts";
import {
  addMessages,
  confirmUpToDate,
  finishNewestLoad,
  finishOlderLoad,
  finishSavedSend,
  finishSavedSendAfterLoad,
  followChannel,
  forgetChannel,
  forgetWorkspace,
  finishCatchUp,
  keepLatestKnownOf,
  markOffline,
  markSending,
  maxCatchUpDistance,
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
  event: null,
  thread: null,
  reply: null,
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

/** `messages` as the cache answers them: a stretch read without replies, from the first to the last. */
const cached = (messages: ReadonlyArray<Message>): MessageStretch => ({
  span: { first: messages[0]?.sequence ?? 1, last: messages.at(-1)?.sequence ?? 0 },
  holdsReplies: false,
  messages,
});

/** `messages` as a feed page brings them: every message from the first to the last. */
const feed = (messages: ReadonlyArray<Message>): MessageStretch => {
  const sequences = messages.map((entry) => entry.sequence);
  return {
    span: { first: Math.min(...sequences), last: Math.max(...sequences) },
    holdsReplies: true,
    messages,
  };
};

const sequencesOf = (state: MessagesState) =>
  state.channel?.messages.map((candidate) => candidate.sequence);

/** The state after `general`'s newest page loaded with `loaded`. */
const loadedWith = (loaded: MessagePage, state: MessagesState = noMessages) => {
  const [started, loading] = followChannel(state, general, undefined);
  return finishNewestLoad(loading, started?.load ?? 0, { kind: "loaded", page: loaded });
};

describe("followChannel", () => {
  it("starts a load for a new channel, none without a token, and none when nothing changed", () => {
    const [started, loading] = followChannel(noMessages, general, undefined);
    expect(started).toEqual({
      kind: "newest",
      accountId: "ada",
      workspaceId: general.workspaceId,
      channelId: general.channelId,
      token: "token-1",
      load: 1,
    });
    expect(loading.channel?.status).toBe("loading");
    const [again, same] = followChannel(loading, general, undefined);
    expect(again).toBeUndefined();
    expect(same).toBe(loading);
    const [none, unconfirmed] = followChannel(
      noMessages,
      { ...general, token: undefined },
      undefined,
    );
    expect(none).toBeUndefined();
    expect(unconfirmed.channel?.status).toBe("unreachable");
    const [, nothing] = followChannel(noMessages, undefined, undefined);
    expect(nothing).toBe(noMessages);
  });

  it("drops another channel's messages, and keeps them for the same channel with a new token", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const [, other] = followChannel(loaded, design, undefined);
    expect(sequencesOf(other)).toEqual([]);
    const [reload, reloading] = followChannel(loaded, { ...general, token: "token-2" }, undefined);
    expect(reload?.token).toBe("token-2");
    expect(sequencesOf(reloading)).toEqual([1, 2, 3]);
    const [, unconfirmed] = followChannel(loaded, { ...general, token: undefined }, undefined);
    expect(unconfirmed.channel?.status).toBe("unreachable");
    expect(sequencesOf(unconfirmed)).toEqual([1, 2, 3]);
  });

  it("does not load by itself with a token the server refused", () => {
    const refused = refuseToken(loadedWith(page(range(1, 3), 3, false)), "token-1");
    // The token leaves while the account is checked again, then comes back.
    const [, checking] = followChannel(refused, { ...general, token: undefined }, undefined);
    const [load, back] = followChannel(checking, general, undefined);
    expect(load).toBeUndefined();
    expect(back.channel?.status).toBe("unreachable");
    // A load the window asks for still runs, and clears the mark once it works.
    const [asked, asking] = startNewestLoad(back);
    const loaded = finishNewestLoad(asking, asked?.load ?? 0, {
      kind: "loaded",
      page: page(range(1, 3), 3, false),
    });
    expect(loaded.refusedTokens.size).toBe(0);
  });
});

describe("opening from the cache", () => {
  it("shows the cached messages at once, then asks for what came after them", () => {
    const [step, opened] = followChannel(noMessages, general, cached(range(5, 7)));
    expect(sequencesOf(opened)).toEqual([5, 6, 7]);
    expect(opened.channel?.hasOlder).toBe(true);
    expect(opened.channel?.status).toBe("loading");
    expect(step).toMatchObject({ kind: "after", after: 7, load: 1 });
    const done = finishCatchUp(
      opened,
      { load: step?.load ?? 0, after: 7 },
      {
        kind: "loaded",
        page: page(range(8, 9), 9, false),
      },
    );
    expect(sequencesOf(done)).toEqual([5, 6, 7, 8, 9]);
    expect(done.channel?.status).toBe("loaded");
  });

  it("shows them without a token: loading while the account is checked, then unreachable", () => {
    const offline = { ...general, token: undefined, accountChecking: true };
    const [none, checking] = followChannel(noMessages, offline, cached(range(4, 6)));
    expect(none).toBeUndefined();
    expect(checking.channel?.status).toBe("loading");
    expect(sequencesOf(checking)).toEqual([4, 5, 6]);
    const [, unreachable] = followChannel(
      checking,
      { ...offline, accountChecking: false },
      undefined,
    );
    expect(unreachable.channel?.status).toBe("unreachable");
    expect(sequencesOf(unreachable)).toEqual([4, 5, 6]);
    // Older messages can still come from the cache: the load runs without a token.
    const [older] = startOlderLoad(unreachable);
    expect(older).toMatchObject({ before: 4, token: undefined });
  });

  it("loads the newest page at once when the channel is known to be far ahead", () => {
    const known = noteLatestSequence(noMessages, general, 10 + maxCatchUpDistance + 1);
    const [step, opened] = followChannel(known, general, cached(range(1, 10)));
    expect(step?.kind).toBe("newest");
    const [near] = followChannel(
      noteLatestSequence(noMessages, general, 10 + maxCatchUpDistance),
      general,
      cached(range(1, 10)),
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
    const [, onDesign] = followChannel(noted, design, cached(range(1, 2, design.channelId)));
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
    const [started, loading] = followChannel(noMessages, general, undefined);
    const [, other] = followChannel(loading, design, undefined);
    const late = finishNewestLoad(other, started?.load ?? 0, {
      kind: "loaded",
      page: page(range(1, 3), 3, false),
    });
    expect(late).toBe(other);
  });

  it("merges a page that ends where the run ends, and keeps hasOlder", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [overlap, overlapping] = startNewestLoad(loaded);
    const merged = finishNewestLoad(overlapping, overlap?.load ?? 0, {
      kind: "loaded",
      page: page(range(61, 100), 100, true),
    });
    expect(sequencesOf(merged)).toEqual(range(51, 100).map((candidate) => candidate.sequence));
    expect(merged.channel?.hasOlder).toBe(true);
  });

  it("replaces the run with a page that reaches past it: it holds no replies", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [overlap, overlapping] = startNewestLoad(loaded);
    const replaced = finishNewestLoad(overlapping, overlap?.load ?? 0, {
      kind: "loaded",
      page: page(range(61, 110), 110, true),
    });
    expect(sequencesOf(replaced)).toEqual(range(61, 110).map((candidate) => candidate.sequence));
    expect(replaced.channel?.run).toEqual({ first: 61, last: 110 });
    expect(replaced.channel?.hasOlder).toBe(true);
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
    const older = finishOlderLoad(loading, started ?? { load: 0, before: 0 }, {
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
    const failed = finishOlderLoad(loading, started ?? { load: 0, before: 0 }, { kind: "failed" });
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
    const late = finishOlderLoad(replaced, older ?? { load: 0, before: 0 }, {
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
    const added = addMessages(
      loaded,
      general,
      feed([message(7), message(6), message(5), message(6)]),
    );
    expect(sequencesOf(added)).toEqual([3, 4, 5, 6, 7]);
  });

  it("leaves out messages older than the run with a gap, and another channel's", () => {
    const loaded = loadedWith(page(range(10, 12), 12, true));
    expect(sequencesOf(addMessages(loaded, general, feed([message(1)])))).toEqual([10, 11, 12]);
    expect(
      sequencesOf(
        addMessages(loaded, design, feed([message(13, { channelId: design.channelId })])),
      ),
    ).toEqual([10, 11, 12]);
    expect(
      sequencesOf(
        addMessages(loaded, general, feed([message(13, { channelId: design.channelId })])),
      ),
    ).toEqual([10, 11, 12]);
  });

  it("knows older messages exist when a send's answer is the first message loaded", () => {
    // The first load failed, so nothing is loaded; then a send's answer
    // brings sequence 60: sequences 1 to 59 exist before it.
    const [started, loading] = followChannel(noMessages, general, undefined);
    const failed = finishNewestLoad(loading, started?.load ?? 0, { kind: "failed" });
    const sent = addMessages(failed, general, feed([message(60, { author: "ada" })]));
    expect(sequencesOf(sent)).toEqual([60]);
    expect(sent.channel?.hasOlder).toBe(true);
    expect(startOlderLoad(sent)[0]?.before).toBe(60);
    // The channel's very first message has nothing before it.
    const first = addMessages(failed, general, feed([message(1, { author: "ada" })]));
    expect(first.channel?.hasOlder).toBe(false);
  });

  it("marks the person's own messages, and keeps an author that no longer exists", () => {
    const loaded = loadedWith(
      page([message(1, { author: "ada" }), message(2, { author: null })], 2, false),
    );
    expect(messagesForView(loaded, idleSending)?.messages).toEqual([
      {
        id: uuid(1),
        sequence: 1,
        author: { userId: "ada", name: "ada" },
        isOwn: true,
        text: "Message 1",
        sentAt: "2026-11-27T12:00:01.000Z",
        event: null,
        thread: null,
        reply: null,
      },
      {
        id: uuid(2),
        sequence: 2,
        author: null,
        isOwn: false,
        text: "Message 2",
        sentAt: "2026-11-27T12:00:02.000Z",
        event: null,
        thread: null,
        reply: null,
      },
    ]);
  });

  it("brings a history line in like any message, with what it says", () => {
    const historyLine: Message = {
      ...message(2, { author: "ada" }),
      text: "",
      event: {
        _tag: "PeopleAdded",
        people: [{ userId: "linus", name: "Linus" }],
        sharedHistory: true,
      },
    };
    const loaded = loadedWith(page([message(1), historyLine], 2, false));
    const next = addMessages(loaded, general, feed([message(3)]));
    expect(
      messagesForView(next, idleSending)?.messages.map((entry) => [
        entry.sequence,
        entry.isOwn,
        entry.text,
        entry.event,
      ]),
    ).toEqual([
      [1, false, "Message 1", null],
      [2, true, "", { people: [{ userId: "linus", name: "Linus" }], sharedHistory: true }],
      [3, false, "Message 3", null],
    ]);
  });
});

describe("sending and offline", () => {
  it("keeps which sends are out and which accounts are offline, the same state when unchanged", () => {
    const sending = markSending(noMessages, uuid(1), true);
    expect([...sending.sending]).toEqual([uuid(1)]);
    expect(markSending(sending, uuid(1), true)).toBe(sending);
    expect(markSending(sending, uuid(1), false).sending.size).toBe(0);
    const offline = markOffline(noMessages, "ada", true);
    expect([...offline.offline]).toEqual(["ada"]);
    expect(markOffline(offline, "ada", true)).toBe(offline);
    expect(markOffline(offline, "ada", false).offline.size).toBe(0);
  });

  it("forgets only the latest sequences of a channel or a workspace that is gone", () => {
    const noted = noteLatestSequence(noteLatestSequence(noMessages, general, 5), design, 7);
    expect([...forgetChannel(noted, general).latestKnown.values()]).toEqual([7]);
    expect(forgetWorkspace(noted, "ada", general.workspaceId).latestKnown.size).toBe(0);
  });
});

/** `general` loaded with messages 1 to 3, and "Hi" being sent with `uuid(1)`. */
const sendingHi = () => markSending(loadedWith(page(range(1, 3), 3, false)), uuid(1), true);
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
    // It looks for what came after the run, which never replaces it.
    expect(step.kind === "shown" ? step.reload : undefined).toMatchObject({
      kind: "after",
      after: 4,
    });
    expect(step.kind === "shown" ? step.reload?.load : undefined).toBe(next.channel?.catchUp);
    expect(sequencesOf(next)).toEqual([1, 2, 3, 4]);
  });

  it("adds the message without a reload once its channel is no longer on screen", () => {
    const [, other] = followChannel(sendingHi(), design, undefined);
    const [step, next] = finishSavedSend(other, savedSend(4));
    expect(step).toEqual({ kind: "shown", reload: undefined });
    expect(next.channel?.target.channelId).toBe(design.channelId);
  });

  it("loads the newest page first when others posted, keeping the list meanwhile", () => {
    const [step, loading] = finishSavedSend(sendingHi(), savedSend(6));
    expect(step.kind).toBe("loadFirst");
    expect(sequencesOf(loading)).toEqual([1, 2, 3]);
    expect(loading.sending.has(uuid(1))).toBe(true);
    const load = step.kind === "loadFirst" ? step.load.load : 0;
    const loaded = finishNewestLoad(loading, load, {
      kind: "loaded",
      page: page([...range(1, 5), savedSend(6).message], 6, false),
    });
    const done = finishSavedSendAfterLoad(loaded, savedSend(6), load);
    expect(sequencesOf(done)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("adds the message alone when the load it waited for failed", () => {
    const [step, loading] = finishSavedSend(sendingHi(), savedSend(6));
    const load = step.kind === "loadFirst" ? step.load.load : 0;
    const failed = finishNewestLoad(loading, load, { kind: "failed" });
    const done = finishSavedSendAfterLoad(failed, savedSend(6), load);
    expect(sequencesOf(done)).toEqual([6]);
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
  });
});

/** What the send queue says of a channel with nothing unsent. */
const idleSending = {
  rows: [],
  sendQueueStatus: "idle",
  queueFull: null,
  savedOnComputer: true,
} as const;

describe("messagesForView", () => {
  it("carries no token or load numbers, and is null with no channel on screen", () => {
    const view = messagesForView(loadedWith(page(range(1, 2), 2, false)), idleSending);
    expect(JSON.stringify(view)).not.toContain("token-1");
    expect(view).not.toHaveProperty("load");
    expect(view?.sendQueueStatus).toBe("idle");
    expect(messagesForView(noMessages, idleSending)).toBeNull();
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
