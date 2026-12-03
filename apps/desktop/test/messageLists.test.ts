import { ChannelNotFound, NotSignedIn, WorkspaceNotFound } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  asPosition,
  maxLateSummaries,
  type MessageStretch,
  type PlacedMessage,
  type PositionedPage,
} from "../src/main/cache/messageRuns.ts";
import { ServerUnreachable } from "../src/main/ServerApi.ts";
import {
  cachedChangeStep,
  cachedChannelsBehind,
  cachedPassMovedForward,
  endsCachedPass,
  maxCachedChannelsPerPass,
  maxChangeCatchUpPages,
  maxLateMessagesAdded,
  startChangeCatchUp,
  withChangedMessagesIn,
} from "../src/main/messages/changeCatchUp.ts";
import { newThread } from "../src/main/messages/openThread.ts";
import { summariesIn } from "../src/main/messages/messageViews.ts";
import { unheldAfter } from "../src/main/messages/unheldSummaries.ts";
import {
  forgetChannel,
  forgetWorkspace,
  keepLatestKnownOf,
  latestKnownOf,
  raiseLatestChange,
  raiseLatestKnown,
  settleLatestKnownOfWorkspace,
} from "../src/main/messages/latestKnown.ts";
import {
  addMessages,
  confirmUpToDate,
  finishNewestLoad,
  finishOlderLoad,
  finishSavedSend,
  followChannel,
  finishCatchUp,
  maxCatchUpPages,
  messagesForView,
  newestPostsIn,
  startCatchUp,
  startCheckForNewer,
  startNewestLoad,
  startOlderLoad,
} from "../src/main/messages/messageLists.ts";
import {
  markOffline,
  markSending,
  type MessagesState,
  noMessages,
  refuseToken,
  noSlackLines,
  withSlackReads,
} from "../src/main/messages/messagesState.ts";

/** The state an answer leaves, whatever load it starts. */
const stateOf = (step: readonly [unknown, MessagesState]) => step[1];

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
): PlacedMessage => ({
  _tag: "Message",
  id: uuid(sequence),
  channelId: extra.channelId ?? general.channelId,
  sequence,
  position: sequence,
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
  mentions: null,
  mentionsReader: false,
});

/** Messages `from` to `to`, both included. */
const range = (from: number, to: number, channelId = general.channelId) =>
  Array.from({ length: to - from + 1 }, (_, index) => message(from + index, { channelId }));

/** A page by position, its largest position `latest` (the messages' positions are their sequences). */
const page = (
  messages: ReadonlyArray<PlacedMessage>,
  latest: number,
  hasMore: boolean,
): PositionedPage => ({
  _tag: "MessagePage",
  messages,
  latestSequence: latest,
  latestPosition: latest,
  hasMore,
});

/** `messages` as the cache answers them: a stretch read without replies, from the first to the last. */
const cached = (messages: ReadonlyArray<PlacedMessage>): MessageStretch => ({
  span: {
    first: asPosition(messages[0]?.position ?? 1),
    last: asPosition(messages.at(-1)?.position ?? 0),
  },
  kind: "page",
  messages,
});

/** `messages` as a feed page brings them: every message from the first to the last. */
const feed = (messages: ReadonlyArray<PlacedMessage>): MessageStretch => {
  const positions = messages.map((entry) => entry.position);
  return {
    span: {
      first: asPosition(Math.min(...positions)),
      last: asPosition(Math.max(...positions)),
    },
    kind: "feed",
    messages,
  };
};

/** `state` having heard that `key` got to position `position`. */
const heardAt = <S extends MessagesState>(state: S, key: typeof general, position: number) =>
  raiseLatestKnown(state, key, asPosition(position));

const sequencesOf = (state: MessagesState) =>
  state.channel?.messages.map((candidate) => candidate.sequence);

/** The state after `general`'s newest page loaded with `loaded`. */
const loadedWith = (loaded: PositionedPage, state: MessagesState = noMessages) => {
  const [started, loading] = followChannel(state, general, undefined);
  return stateOf(finishNewestLoad(loading, started?.load ?? 0, { kind: "loaded", page: loaded }));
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
    const loaded = stateOf(
      finishNewestLoad(asking, asked?.load ?? 0, {
        kind: "loaded",
        page: page(range(1, 3), 3, false),
      }),
    );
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
    const done = stateOf(
      finishCatchUp(
        opened,
        { load: step?.load ?? 0, after: asPosition(7) },
        {
          kind: "loaded",
          page: page(range(8, 9), 9, false),
        },
      ),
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

  it("pages on from the cached run however far ahead the channel is known: positions are times", () => {
    // A position counts microseconds, not messages: far ahead says nothing
    // of how many are missing.
    const known = heardAt(noMessages, general, 10 + 2 ** 44);
    const [step, opened] = followChannel(known, general, cached(range(1, 10)));
    expect(step).toMatchObject({ kind: "after", after: 10 });
    expect(sequencesOf(opened)).toEqual(range(1, 10).map((entry) => entry.sequence));
  });

  it(`loads the newest page once ${maxCatchUpPages} catch-up pages in a row said more follow`, () => {
    const behind = heardAt(loadedWith(page(range(1, 3), 3, false)), general, 1_000);
    expect(startCatchUp(behind, maxCatchUpPages - 1)[0]).toMatchObject({ kind: "after", after: 3 });
    expect(startCatchUp(behind, maxCatchUpPages)[0]?.kind).toBe("newest");
    // A look for newer messages starts the count afresh.
    expect(startCheckForNewer(behind)[0]).toMatchObject({ kind: "after", after: 3 });
  });
});

describe("latest sequences", () => {
  it("are kept for every channel, so one opened later knows it is behind", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const noted = settleLatestKnownOfWorkspace(
      loaded,
      general.accountId,
      general.workspaceId,
      [
        { channelId: general.channelId, latestPosition: 5 },
        { channelId: design.channelId, latestPosition: 9 },
      ],
      loaded,
    );
    const [step] = startCatchUp(noted);
    expect(step).toMatchObject({ kind: "after", after: 3 });
    // Lower numbers change nothing.
    expect(heardAt(noted, design, 4)).toBe(noted);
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

  it("correct a number a notice made up, unless one was heard while the request was out (#30)", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    // A notice says the channel got to 1,000,000, which is not true: the
    // channel keeps catching up and never confirms it is up to date.
    const misled = raiseLatestChange(heardAt(loaded, general, 1_000_000), general, 500);
    expect(startCatchUp(misled)[0]).toMatchObject({ kind: "after", after: 3 });
    const failed = {
      ...misled,
      channel: misled.channel && { ...misled.channel, status: "unreachable" as const },
    };
    expect(confirmUpToDate(failed, general)).toBe(failed);
    // The latest positions, asked after that, say 3: the number comes down.
    const settled = settleLatestKnownOfWorkspace(
      failed,
      general.accountId,
      general.workspaceId,
      [{ channelId: general.channelId, latestPosition: 3, latestChange: 0 }],
      failed,
    );
    expect(latestKnownOf(settled, general)).toBe(3);
    expect(
      settled.latestChanges.get(`${general.accountId} ${general.workspaceId} ${general.channelId}`),
    ).toBe(0);
    expect(startCatchUp(settled)[0]).toBeUndefined();
    expect(confirmUpToDate(settled, general).channel?.status).toBe("loaded");
    // A number heard while the request was out stays: the answer may have
    // been read before it. The next answer settles it.
    const heardMeanwhile = heardAt(loaded, general, 7);
    const kept = settleLatestKnownOfWorkspace(
      heardMeanwhile,
      general.accountId,
      general.workspaceId,
      [{ channelId: general.channelId, latestPosition: 3 }],
      loaded,
    );
    expect(latestKnownOf(kept, general)).toBe(7);
    // An answer that names no position (an older server) changes nothing.
    expect(
      settleLatestKnownOfWorkspace(
        misled,
        general.accountId,
        general.workspaceId,
        [{ channelId: general.channelId }],
        misled,
      ),
    ).toBe(misled);
  });

  it("confirm the channel on screen is up to date after a failure, only when nothing is missing", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const failed = {
      ...loaded,
      channel: loaded.channel && { ...loaded.channel, status: "unreachable" as const },
    };
    expect(confirmUpToDate(failed, general).channel?.status).toBe("loaded");
    const behind = heardAt(failed, general, 4);
    expect(confirmUpToDate(behind, general)).toBe(behind);
  });
});

describe("finishNewestLoad", () => {
  it("keeps the messages it had when a load fails", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const [started, loading] = startNewestLoad(loaded);
    const failed = stateOf(finishNewestLoad(loading, started?.load ?? 0, { kind: "failed" }));
    expect(failed.channel?.status).toBe("unreachable");
    expect(sequencesOf(failed)).toEqual([1, 2, 3]);
  });

  it("drops a late answer once another channel is on screen", () => {
    const [started, loading] = followChannel(noMessages, general, undefined);
    const [, other] = followChannel(loading, design, undefined);
    const late = stateOf(
      finishNewestLoad(other, started?.load ?? 0, {
        kind: "loaded",
        page: page(range(1, 3), 3, false),
      }),
    );
    expect(late).toBe(other);
  });

  it("merges a page that ends where the run ends, and keeps hasOlder", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [overlap, overlapping] = startNewestLoad(loaded);
    const merged = stateOf(
      finishNewestLoad(overlapping, overlap?.load ?? 0, {
        kind: "loaded",
        page: page(range(61, 100), 100, true),
      }),
    );
    expect(sequencesOf(merged)).toEqual(range(51, 100).map((candidate) => candidate.sequence));
    expect(merged.channel?.hasOlder).toBe(true);
  });

  it("replaces the run with a page that reaches past it: it holds no replies", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [overlap, overlapping] = startNewestLoad(loaded);
    const replaced = stateOf(
      finishNewestLoad(overlapping, overlap?.load ?? 0, {
        kind: "loaded",
        page: page(range(61, 110), 110, true),
      }),
    );
    expect(sequencesOf(replaced)).toEqual(range(61, 110).map((candidate) => candidate.sequence));
    expect(replaced.channel?.run).toEqual({ first: 61, last: 110 });
    expect(replaced.channel?.hasOlder).toBe(true);
  });

  it("replaces the run when the page leaves a gap after it", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const [started, loading] = startNewestLoad(loaded);
    const replaced = stateOf(
      finishNewestLoad(loading, started?.load ?? 0, {
        kind: "loaded",
        page: page(range(71, 120), 120, true),
      }),
    );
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
    const older = stateOf(
      finishOlderLoad(loading, started ?? { load: 0, before: asPosition(0) }, {
        kind: "loaded",
        page: page(range(1, 50), 100, false),
      }),
    );
    expect(sequencesOf(older)).toEqual(range(1, 100).map((candidate) => candidate.sequence));
    expect(older.channel?.hasOlder).toBe(false);
    expect(older.channel?.olderStatus).toBe("idle");
    expect(startOlderLoad(older)[0]).toBeUndefined();
  });

  it("keeps everything and says failed when the load fails", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [started, loading] = startOlderLoad(loaded);
    const failed = stateOf(
      finishOlderLoad(loading, started ?? { load: 0, before: asPosition(0) }, { kind: "failed" }),
    );
    expect(failed.channel?.olderStatus).toBe("failed");
    expect(sequencesOf(failed)).toEqual(sequencesOf(loaded));
    // Try again.
    expect(startOlderLoad(failed)[0]?.before).toBe(51);
  });

  it("drops an older page once a newer page replaced the run", () => {
    const loaded = loadedWith(page(range(51, 100), 100, true));
    const [older, loadingOlder] = startOlderLoad(loaded);
    const [newest, loadingNewest] = startNewestLoad(loadingOlder);
    const replaced = stateOf(
      finishNewestLoad(loadingNewest, newest?.load ?? 0, {
        kind: "loaded",
        page: page(range(201, 250), 250, true),
      }),
    );
    const late = stateOf(
      finishOlderLoad(replaced, older ?? { load: 0, before: asPosition(0) }, {
        kind: "loaded",
        page: page(range(1, 50), 250, false),
      }),
    );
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
    const failed = stateOf(finishNewestLoad(loading, started?.load ?? 0, { kind: "failed" }));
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
        position: 1,
        author: { userId: "ada", name: "ada" },
        isOwn: true,
        text: "Message 1",
        sentAt: "2026-11-27T12:00:01.000Z",
        event: null,
        thread: null,
        reply: null,
        mentions: null,
        mentionsReader: false,
        editedAt: null,
        change: 0,
        canEdit: true,
        deleted: false,
        reactions: [],
      },
      {
        id: uuid(2),
        sequence: 2,
        position: 2,
        author: null,
        isOwn: false,
        text: "Message 2",
        sentAt: "2026-11-27T12:00:02.000Z",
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
      },
    ]);
  });

  it("brings a history line in like any message, with what it says", () => {
    const historyLine: PlacedMessage = {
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
    const noted = heardAt(heardAt(noMessages, general, 5), design, 7);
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
  latestPosition: asPosition(sequence),
});

/** A reply of Ada's at `sequence` to the message at `parent`, also sent to the channel or not. */
const replyAt = (sequence: number, parent: number, alsoInChannel: boolean): PlacedMessage => ({
  ...message(sequence, { author: "ada", clientMessageId: uuid(1) }),
  reply: {
    parentMessageId: uuid(parent),
    parentSequence: parent,
    parentExcerpt: `Message ${parent}`,
    parentExcerptCut: false,
    alsoInChannel,
    thread: {
      replyCount: 1,
      lastReplyAt: message(sequence).createdAt,
      lastReplySequence: sequence,
      recentRepliers: [],
      following: false,
      lastSeenSequence: 0,
    },
  },
});

/** {@link savedSend} at position 4000: a time, far past the run's end. */
const savedFarAway = (sequence: number) => ({
  ...savedSend(sequence),
  message: { ...savedSend(sequence).message, position: 4_000 },
  latestPosition: asPosition(4_000),
});

describe("finishSavedSend", () => {
  it("shows a message that continues the list at once, and reloads after", () => {
    const [step, next] = finishSavedSend(sendingHi(), savedSend(4));
    if (step.kind !== "done") throw new Error("Not shown");
    // It looks for what came after the run, which never replaces it.
    expect(step.reload).toMatchObject({ kind: "after", after: 4 });
    expect(step.reload?.load).toBe(next.channel?.catchUp);
    expect(sequencesOf(next)).toEqual([1, 2, 3, 4]);
    // Still marked as being sent: `Messages` ends that as it takes the
    // message out of the queue (`leaveQueue`).
    expect(next.sending.has(uuid(1))).toBe(true);
  });

  it("joins the run at once when it took the next sequence, however far its position is", () => {
    // A position is a time: the next message lies far past the run's end.
    const [step, next] = finishSavedSend(sendingHi(), savedFarAway(4));
    expect(step.kind).toBe("done");
    expect(next.channel?.run).toEqual({ first: 1, last: 4_000 });
    expect(next.channel?.lastSequence).toBe(4);
    expect(sequencesOf(next)).toEqual([1, 2, 3, 4]);
    // Someone posted between (sequence 4): left out, and the page after
    // the run's end brings both.
    const [between, waiting] = finishSavedSend(sendingHi(), savedFarAway(5));
    if (between.kind !== "left-out") throw new Error("Not left out");
    expect(between.load).toMatchObject({ kind: "after", after: 3 });
    expect(waiting.sending.has(uuid(1))).toBe(true);
    expect(sequencesOf(waiting)).toEqual([1, 2, 3]);
  });

  it("adds the message without a reload once its channel is no longer on screen", () => {
    const [, other] = followChannel(sendingHi(), design, undefined);
    const [step, next] = finishSavedSend(other, savedSend(4));
    expect(step).toEqual({ kind: "done", reload: undefined });
    expect(next.channel?.target.channelId).toBe(design.channelId);
  });

  it("never starts a run: with none, it loads the newest page, which brings the message", () => {
    // The first load failed: no run. The saved message is a plain reply,
    // a reply also sent, or a message.
    for (const saved of [
      replyAt(3, 1, false),
      replyAt(3, 1, true),
      message(3, { author: "ada", clientMessageId: uuid(1) }),
    ]) {
      const [first, loading] = followChannel(noMessages, general, undefined);
      const failed = markSending(
        stateOf(finishNewestLoad(loading, first?.load ?? 0, { kind: "failed" })),
        uuid(1),
        true,
      );
      const [step, next] = finishSavedSend(failed, { ...savedSend(3), message: saved });
      if (step.kind !== "left-out") throw new Error("Not left out");
      expect(next.channel?.run).toBeUndefined();
      expect(sequencesOf(next)).toEqual([]);
      expect(next.channel?.hasOlder).toBe(false);
      expect(latestKnownOf(next, general)).toBe(3);
      // Still being sent until the newest page brings it.
      expect(next.sending.has(uuid(1))).toBe(true);
      expect(step.load).toMatchObject({ kind: "newest" });
      expect(step.load?.load).toBe(next.channel?.load);
      const parent = {
        ...message(1),
        thread: {
          replyCount: 1,
          lastReplyAt: message(3).createdAt,
          lastReplySequence: 3,
          recentRepliers: [],
          following: false,
          lastSeenSequence: 0,
        },
      };
      const loaded = stateOf(
        finishNewestLoad(next, step.load?.load ?? 0, {
          kind: "loaded",
          page: page(
            saved.reply?.alsoInChannel === false
              ? [parent, message(2)]
              : [parent, message(2), saved],
            3,
            false,
          ),
        }),
      );
      expect(loaded.channel?.run).toEqual({ first: 1, last: 3 });
      expect(sequencesOf(loaded)).toEqual(
        saved.reply?.alsoInChannel === false ? [1, 2] : [1, 2, 3],
      );
      // A plain reply shows as its parent's summary.
      expect(loaded.channel?.messages[0]?.thread?.replyCount).toBe(1);
    }
  });

  it("waits for the load out already when there is no run, and starts none of its own", () => {
    const [, loading] = followChannel(noMessages, general, undefined);
    const [step, next] = finishSavedSend(loading, savedSend(3));
    expect(step).toEqual({ kind: "left-out", load: undefined });
    expect(next.channel?.run).toBeUndefined();
    expect(next.channel?.load).toBe(loading.channel?.load);
  });

  it("never replaces the run with an answer that leaves a gap, also when the reload fails", () => {
    // Loaded through 1; another computer posted 2; the person's message
    // was saved at 3: a plain reply, a reply also sent, or a message.
    for (const saved of [
      replyAt(3, 1, false),
      replyAt(3, 1, true),
      message(3, { author: "ada" }),
    ]) {
      const loaded = markSending(loadedWith(page(range(1, 1), 1, false)), uuid(1), true);
      const [step, next] = finishSavedSend(loaded, { ...savedSend(3), message: saved });
      if (step.kind !== "left-out") throw new Error("Not left out");
      expect(step.load).toMatchObject({ kind: "after", after: 1 });
      expect(next.channel?.run).toEqual({ first: 1, last: 1 });
      expect(sequencesOf(next)).toEqual([1]);
      // Still being sent until the reload brings it.
      expect(next.sending.has(uuid(1))).toBe(true);
      const failed = stateOf(
        finishCatchUp(
          next,
          { load: step.load?.load ?? 0, after: asPosition(1) },
          { kind: "failed" },
        ),
      );
      expect(failed.channel?.run).toEqual({ first: 1, last: 1 });
      expect(sequencesOf(failed)).toEqual([1]);
      // The next look asks from the run's end, so the gap comes with it.
      expect(startCheckForNewer(failed)[0]).toMatchObject({ kind: "after", after: 1 });
      const caughtUp = stateOf(
        finishCatchUp(
          startCheckForNewer(failed)[1],
          { load: startCheckForNewer(failed)[0]?.load ?? 0, after: asPosition(1) },
          { kind: "loaded", page: page([message(2), saved], 3, false) },
        ),
      );
      expect(caughtUp.channel?.run).toEqual({ first: 1, last: 3 });
      expect(sequencesOf(caughtUp)).toEqual(
        saved.reply?.alsoInChannel === false ? [1, 2] : [1, 2, 3],
      );
    }
  });

  it("brings its thread's newer summary to the parent even when it leaves a gap", () => {
    const loaded = loadedWith(page(range(1, 1), 1, false));
    const [, next] = finishSavedSend(loaded, { ...savedSend(3), message: replyAt(3, 1, false) });
    expect(next.channel?.messages[0]?.thread?.replyCount).toBe(1);
  });
});

/** Message `sequence` as a parent whose last reply is at `last`, with `count` replies. */
const parentWith = (sequence: number, count: number, last: number): PlacedMessage => ({
  ...message(sequence),
  thread: {
    replyCount: count,
    lastReplyAt: message(last).createdAt,
    lastReplySequence: last,
    recentRepliers: [],
    following: false,
    lastSeenSequence: 0,
  },
});

describe("a run replaced", () => {
  it("keeps a parent's newer summary when a late newest page replaces the run", () => {
    // The run holds 1 to 3, and its parent at 2 has three replies, the
    // last at 9 (a thread page told it); a newest page read when it had
    // two arrives late and reaches past the run.
    const loaded = loadedWith(page([message(1), parentWith(2, 3, 9), message(3)], 3, false));
    const [started, loading] = startNewestLoad(loaded);
    const replaced = stateOf(
      finishNewestLoad(loading, started?.load ?? 0, {
        kind: "loaded",
        page: page([parentWith(2, 2, 8), message(10)], 10, true),
      }),
    );
    expect(replaced.channel?.run).toEqual({ first: 2, last: 10 });
    expect(replaced.channel?.messages[0]?.thread?.replyCount).toBe(3);
    // An older summary in the old run gives way to the page's newer one.
    const [again, reloading] = startNewestLoad(replaced);
    const newer = stateOf(
      finishNewestLoad(reloading, again?.load ?? 0, {
        kind: "loaded",
        page: page([parentWith(2, 4, 11), message(12)], 12, true),
      }),
    );
    expect(newer.channel?.messages[0]?.thread?.replyCount).toBe(4);
  });
});

describe("newestPostsIn", () => {
  it("names each author's newest message by the text box it was written in", () => {
    const loaded = loadedWith(page([message(1, { author: "ada" }), replyAt(3, 1, true)], 3, false));
    const posts = newestPostsIn(loaded, general);
    expect(posts?.get(null)?.get("ada")).toBe(1);
    // A reply also sent to the main list was written in its thread.
    expect(posts?.get(uuid(1))?.get("ada")).toBe(3);
    expect(newestPostsIn(loaded, design)).toBeUndefined();
  });
});

/** What the send queue says of a channel with nothing unsent. */
const idleSending = {
  rows: [],
  sendQueueStatus: "idle",
  queueFull: null,
  savedOnComputer: true,
  editAvailability: "available",
  moderates: false,
  slackWritable: true,
  reactionFailures: [],
} as const;

/** Ada's message 4 at `change`, still not sent to Slack or not. */
const notSent = (change: number, still: boolean): PlacedMessage => ({
  ...message(4, { author: "ada" }),
  change,
  ...(still ? { slackNotSent: true, slackNotSentReason: "unavailable" } : {}),
});

describe("messagesForView", () => {
  it("carries no token or load numbers, and is null with no channel on screen", () => {
    const view = messagesForView(loadedWith(page(range(1, 2), 2, false)), idleSending);
    expect(JSON.stringify(view)).not.toContain("token-1");
    expect(view).not.toHaveProperty("load");
    expect(view?.sendQueueStatus).toBe("idle");
    expect(messagesForView(noMessages, idleSending)).toBeNull();
  });

  it("names the messages found deleted and dropped while the channel is on screen, if any", () => {
    const loaded = loadedWith(page(range(1, 2), 2, false));
    expect(messagesForView(loaded, idleSending)).not.toHaveProperty("droppedIds");
    const channel = loaded.channel!;
    const dropped = { ...loaded, channel: { ...channel, dropped: new Map([[2, "m-gone"]]) } };
    expect(messagesForView(dropped, idleSending)?.droppedIds).toEqual(["m-gone"]);
  });

  it("turns Edit off on the own author's messages from Slack once the channel is not synced", () => {
    const loaded = loadedWith(
      page(
        [{ ...message(1, { author: "ada" }), fromSlack: true }, message(2, { author: "ada" })],
        2,
        false,
      ),
    );
    const synced = messagesForView(loaded, idleSending)?.messages;
    expect(synced?.map((entry) => entry.canEdit)).toEqual([true, true]);
    const notSynced = messagesForView(loaded, { ...idleSending, slackWritable: false })?.messages;
    expect(notSynced?.map((entry) => entry.canEdit)).toEqual([false, true]);
  });

  it("lists the person's deletes Slack did not take with why, and forgets one Slack took", () => {
    const deleted = (slackNotSent: boolean, change = 5): PlacedMessage => ({
      ...message(3, { author: "ada" }),
      text: "",
      change,
      deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 13)),
      ...(slackNotSent ? { slackNotSent: true, slackNotSentReason: "not-in-channel" } : {}),
    });
    const held = withSlackReads(noSlackLines, [deleted(true), message(4)]);
    expect([...held.slackNotDeleted]).toEqual([
      [uuid(3), { sentAt: "2026-11-27T12:00:03.000Z", reason: "not-in-channel", done: false }],
    ]);
    expect(withSlackReads(held, [message(4)])).toBe(held);
    expect([...withSlackReads(held, [deleted(false)]).slackNotDeleted]).toEqual([]);
    const loaded = loadedWith(page(range(1, 2), 2, false));
    const shown = { ...loaded, channel: { ...loaded.channel!, ...held } };
    expect(messagesForView(shown, idleSending)?.slackNotDeleted).toEqual([
      { messageId: uuid(3), sentAt: "2026-11-27T12:00:03.000Z", reason: "not-in-channel" },
    ]);
  });

  it("ends a Try again once its message is read with a larger change: sent, deleted in Slack, or failed again", () => {
    const pressed = { ...noSlackLines, slackRetries: new Map([[uuid(4), 2]]) };
    // A copy no newer than the press changes nothing.
    expect(withSlackReads(pressed, [notSent(2, true)])).toBe(pressed);
    // Try again's own stamp reads on its way: the press waits for the next.
    const onItsWay = withSlackReads(pressed, [{ ...notSent(3, false), slackPending: true }]);
    expect([...onItsWay.slackRetries]).toEqual([[uuid(4), 3]]);
    expect([...onItsWay.slackSent]).toEqual([]);
    expect([...withSlackReads(onItsWay, [notSent(4, false)]).slackSent]).toEqual([uuid(4)]);
    const sent = withSlackReads(pressed, [notSent(3, false)]);
    expect([...sent.slackRetries]).toEqual([]);
    expect([...sent.slackSent]).toEqual([uuid(4)]);
    const failedAgain = withSlackReads(pressed, [notSent(3, true)]);
    expect([...failedAgain.slackRetries]).toEqual([]);
    expect([...failedAgain.slackSent]).toEqual([]);
    // A delete Slack then took shows as done until the channel changes.
    const deletedLine = withSlackReads(noSlackLines, [
      { ...notSent(5, true), deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 13)), text: "" },
    ]);
    const retried = { ...deletedLine, slackRetries: new Map([[uuid(4), 5]]) };
    const done = withSlackReads(retried, [
      {
        ...notSent(6, false),
        deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 27, 13)),
        text: "",
      },
    ]);
    expect(done.slackNotDeleted.get(uuid(4))?.done).toBe(true);
    const loaded = loadedWith(page(range(1, 2), 2, false));
    const shown = { ...loaded, channel: { ...loaded.channel!, ...done } };
    expect(messagesForView(shown, idleSending)?.slackNotDeleted?.[0]?.done).toBe(true);
  });
});

describe("keepLatestKnownOf", () => {
  it("forgets the latest sequences of accounts that left, and keeps the rest", () => {
    const graceGeneral = { ...general, accountId: "grace" };
    const noted = heardAt(heardAt(heardAt(noMessages, general, 5), design, 7), graceGeneral, 9);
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

/** Message `sequence` deleted, taking change `change`. */
const deletedCopy = (sequence: number, change: number): PlacedMessage => ({
  ...message(sequence),
  text: "",
  author: null,
  change,
  deletedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 29) + change * 1000),
});

describe("a deleted message", () => {
  it("leaves the main list by its change, and a page read before the delete never brings it back", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const deleted = withChangedMessagesIn(loaded, general, [deletedCopy(2, 1)], {
      from: 0,
      reached: 1,
    });
    expect(sequencesOf(deleted)).toEqual([1, 3]);
    expect(deleted.channel?.dropped).toEqual(new Map([[2, uuid(2)]]));
    // The newest page read before the delete, merged or in place of the run.
    expect(sequencesOf(addMessages(deleted, general, feed(range(1, 3))))).toEqual([1, 3]);
    const [started, loading] = startNewestLoad(deleted);
    const replaced = stateOf(
      finishNewestLoad(loading, started?.load ?? 0, {
        kind: "loaded",
        page: page(range(1, 3), 3, false),
        fresh: true,
      }),
    );
    expect(sequencesOf(replaced)).toEqual([1, 3]);
    // Another channel starts with nothing dropped.
    expect(followChannel(deleted, design, undefined)[1].channel?.dropped.size).toBe(0);
  });

  it("is dropped when a send's answer brings it deleted", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const added = addMessages(loaded, general, feed([deletedCopy(3, 2)]));
    expect(sequencesOf(added)).toEqual([1, 2]);
  });
});

/** A reply at `sequence` to the parent at `parent`, carrying its summary of `count` replies. */
const replyCounting = (sequence: number, parent: number, count: number): PlacedMessage => {
  const base = replyAt(sequence, parent, false);
  return base.reply === null
    ? base
    : {
        ...base,
        reply: { ...base.reply, thread: { ...base.reply.thread, replyCount: count } },
      };
};

/** The page of 1 to 50 read when the channel's latest was `latest`, its parent at 10 counting two replies. */
const olderPage = (latest: number) =>
  page(
    range(1, 50).map((entry) => (entry.sequence === 10 ? parentWith(10, 2, 40) : entry)),
    latest,
    false,
  );

/** The summaries replies at `sequence` onwards tell of `parents`, each the second reply. */
const tell = (parents: ReadonlyArray<number>, sequence: number) =>
  summariesIn(
    parents.map((parent, index) => replyCounting(sequence + index, parent, 2)),
    general.accountId,
  );

/** `unheld` after a merged stretch told of `summaries` and brought no parent. */
const noted = (summaries: ReturnType<typeof tell>, unheld: ReturnType<typeof tell>) =>
  unheldAfter(
    unheld,
    { change: "merge", summaries, entered: [], messages: [], dropped: new Map() },
    general.accountId,
  );

describe("a thread's summary", () => {
  it("is not lost when an older page read before a live reply arrives after it (#38)", () => {
    // The run holds 51 to 100; an older page is asked for.
    const setUp = () => {
      const loaded = loadedWith(page(range(51, 100), 100, true));
      const [older, loadingOlder] = startOlderLoad(loaded);
      // Meanwhile a reply (101) to message 10, older than the run, comes
      // live: the catch-up brings it, telling of three replies.
      const [catchUp, catchingUp] = startCatchUp(heardAt(loadingOlder, general, 101));
      if (catchUp?.kind !== "after") throw new Error("No catch-up");
      const fed = stateOf(
        finishCatchUp(catchingUp, catchUp, {
          kind: "loaded",
          page: page([replyCounting(101, 10, 3)], 101, false),
        }),
      );
      expect(fed.channel?.unheldSummaries.get(uuid(10))?.summary.replyCount).toBe(3);
      return { fed, older: older ?? { load: 0, before: asPosition(0) } };
    };

    // The older page was read before the reply: its parent says two.
    const { fed, older } = setUp();
    const merged = stateOf(finishOlderLoad(fed, older, { kind: "loaded", page: olderPage(100) }));
    const parent = merged.channel?.messages.find((entry) => entry.id === uuid(10));
    expect(parent?.thread?.replyCount).toBe(3);
    expect(parent?.thread?.lastReplySequence).toBe(101);
    expect(merged.channel?.unheldSummaries.size).toBe(0);

    // Read after the reply, the page's copy knew of it: its own count
    // stands, even a lower one (as a delete of the reply would leave it).
    const again = setUp();
    const after = stateOf(
      finishOlderLoad(again.fed, again.older, { kind: "loaded", page: olderPage(102) }),
    );
    const parentAfter = after.channel?.messages.find((entry) => entry.id === uuid(10));
    expect(parentAfter?.thread?.replyCount).toBe(2);

    // A run replaced forgets what it kept, as the cache's rows go with it.
    const replacing = setUp();
    const [newest, loadingNewest] = startNewestLoad(replacing.fed);
    const replaced = stateOf(
      finishNewestLoad(loadingNewest, newest?.load ?? 0, {
        kind: "loaded",
        page: page(range(200, 249), 249, true),
      }),
    );
    expect(replaced.channel?.unheldSummaries.size).toBe(0);
  });

  it("keeps at most a bounded number of late summaries, the oldest noted going first", () => {
    const all = Array.from({ length: maxLateSummaries + 1 }, (_, index) => index + 1);
    const full = noted(tell(all, 10_000), new Map());
    expect(full.size).toBe(maxLateSummaries);
    expect(full.has(uuid(1))).toBe(false);
    // Parent 2 told of again, newer: it counts as noted last, so 3 goes next.
    const again = noted(tell([2], 20_000), full);
    const more = noted(tell([maxLateSummaries + 2], 30_000), again);
    expect(more.has(uuid(2))).toBe(true);
    expect(more.has(uuid(3))).toBe(false);
  });

  it("never goes back to an edit's copy read before a reply the feed brought first", () => {
    // The parent at 1 has three replies, the last at 4; it was edited
    // while away (change 5), and reply 6 came since.
    const loaded = loadedWith(page([parentWith(1, 3, 4), message(5)], 5, false));
    const fed = addMessages(loaded, general, feed([replyCounting(6, 1, 4)]));
    expect(fed.channel?.messages[0]?.thread?.replyCount).toBe(4);
    // The catch-up of changes then reads the edit's copy, read before reply 6.
    const editedCopy: PlacedMessage = { ...parentWith(1, 3, 4), text: "Fixed", change: 5 };
    const changed = withChangedMessagesIn(fed, general, [editedCopy], { from: 0, reached: 5 });
    expect(changed.channel?.messages[0]?.text).toBe("Fixed");
    expect(changed.channel?.messages[0]?.thread?.replyCount).toBe(4);
    expect(changed.channel?.messages[0]?.thread?.lastReplySequence).toBe(6);
  });

  it("goes back when its last reply is deleted, and a stale page never brings the count back", () => {
    const loaded = loadedWith(page([parentWith(1, 2, 3), message(4)], 4, false));
    const fed = addMessages(loaded, general, feed([replyCounting(5, 1, 3)]));
    expect(fed.channel?.messages[0]?.thread?.replyCount).toBe(3);
    // Reply 5 deleted: its tombstone (change 1), then the parent (change 2).
    const deletedReply: PlacedMessage = {
      ...deletedCopy(5, 1),
      reply: replyCounting(5, 1, 3).reply,
    };
    const parentAfter: PlacedMessage = { ...parentWith(1, 2, 3), change: 2 };
    const deleted = withChangedMessagesIn(fed, general, [deletedReply, parentAfter], {
      from: 0,
      reached: 2,
    });
    expect(deleted.channel?.messages[0]?.thread?.replyCount).toBe(2);
    // A feed page read before the delete brings reply 5 and its count.
    const stale = addMessages(deleted, general, feed([replyCounting(5, 1, 3)]));
    expect(stale.channel?.messages[0]?.thread?.replyCount).toBe(2);
  });
});

/** Message `sequence`, written by the history copy and read with change `change`. */
const copied = (sequence: number, change: number): PlacedMessage => ({
  ...message(sequence),
  change,
  slackHistory: true,
});

const copiedAt = (sequence: number, position: number, change: number): PlacedMessage => ({
  ...copied(sequence, change),
  position,
});

describe("a late insert (the Slack history copy)", () => {
  it("is added inside the run, says older messages exist below it, and keeps its mark", () => {
    // Older messages exist: the run starts at its first message, 10.
    const loaded = loadedWith(page([message(10), message(100)], 100, true));
    const changed = withChangedMessagesIn(
      loaded,
      general,
      [copied(60, 1), copied(40, 2), copied(5, 3)],
      { from: 0, reached: 3 },
    );
    expect(sequencesOf(changed)).toEqual([10, 40, 60, 100]);
    expect(changed.channel?.messages[1]?.slackHistory).toBe(true);
    expect(changed.channel?.hasOlder).toBe(true);
    expect(changed.channel?.lateAdded).toBe(2);
    // An older page then brings the one below.
    const [older, asking] = startOlderLoad(changed);
    expect(older?.before).toBe(10);
    const paged = stateOf(
      finishOlderLoad(asking, older ?? { load: 0, before: asPosition(10) }, {
        kind: "loaded",
        page: page([copied(5, 3)], 100, false),
      }),
    );
    expect(sequencesOf(paged)).toEqual([5, 10, 40, 60, 100]);
  });

  it("is added below the first message of a run that holds the channel from its start", () => {
    // Nothing older when read: the run claims from position 1, so a copy
    // landing below the first message by time is a late insert inside it.
    const loaded = loadedWith(page([message(10), message(100)], 100, false));
    expect(loaded.channel?.run?.first).toBe(1);
    expect(loaded.channel?.hasOlder).toBe(false);
    const changed = withChangedMessagesIn(loaded, general, [copied(5, 3)], { from: 0, reached: 3 });
    expect(sequencesOf(changed)).toEqual([5, 10, 100]);
    expect(changed.channel?.hasOlder).toBe(false);
  });

  it("lands among the channel's own messages by position, whatever its sequence, and an edit keeps it there", () => {
    // The channel's own at positions 10, 20 and 30; Slack's history copied
    // after the link, with sequences above them, at 15 and 25.
    const loaded = loadedWith(page([message(10), message(20), message(30)], 30, true));
    const changed = withChangedMessagesIn(
      loaded,
      general,
      [copiedAt(901, 25, 1), copiedAt(902, 15, 2)],
      {
        from: 0,
        reached: 2,
      },
    );
    expect(sequencesOf(changed)).toEqual([10, 902, 20, 901, 30]);
    // An edit's answer carries no position: the row stays where it is.
    const { position: _position, ...edited } = {
      ...copiedAt(901, 25, 3),
      text: "Edited in Slack",
    };
    const after = withChangedMessagesIn(changed, general, [edited], { from: 2, reached: 3 });
    expect(after.channel?.messages.map((entry) => [entry.position, entry.text])).toEqual([
      [10, "Message 10"],
      [15, "Message 902"],
      [20, "Message 20"],
      [25, "Edited in Slack"],
      [30, "Message 30"],
    ]);
  });

  it("is added to the open thread when the thread is known there", () => {
    const loaded = loadedWith(page([parentWith(10, 1, 11), message(20)], 20, false));
    const opened = {
      ...loaded,
      thread: {
        ...newThread(uuid(10), loaded.channel?.messages ?? [], "loaded"),
        knownFrom: asPosition(11),
      },
    };
    const reply = { ...replyAt(15, 10, false), change: 1, slackHistory: true };
    const other = { ...replyAt(16, 12, false), change: 2 };
    const changed = withChangedMessagesIn(opened, general, [reply, other], { from: 0, reached: 2 });
    expect(changed.thread?.replies.map((entry) => entry.sequence)).toEqual([15]);
    // A plain reply never enters the main list.
    expect(sequencesOf(changed)).toEqual([10, 20]);
  });

  it("past a page of them, the newest page replaces the run", () => {
    const loaded = loadedWith(page([message(1), message(500)], 500, false));
    const many = Array.from({ length: maxLateMessagesAdded }, (_, index) =>
      copied(2 + index, index + 1),
    );
    const changed = withChangedMessagesIn(loaded, general, many, {
      from: 0,
      reached: maxLateMessagesAdded,
    });
    expect(changed.channel?.lateAdded).toBe(maxLateMessagesAdded);
    const [step] = startChangeCatchUp(changed);
    expect(step?.kind).toBe("newest");
  });
});

describe("the cached channels not on screen", () => {
  it("are caught up when behind what was heard, never the one on screen, a bounded number a pass", () => {
    const loaded = loadedWith(page(range(1, 2), 2, false));
    const channelIds = Array.from(
      { length: maxCachedChannelsPerPass + 3 },
      (_, index) => `20000000-0000-4000-8000-${String(100 + index).padStart(12, "0")}`,
    );
    const heard = [general.channelId, ...channelIds].reduce(
      (state, channelId) => raiseLatestChange(state, { ...general, channelId }, 4),
      loaded,
    );
    const saved = new Map([
      [general.channelId, 0],
      ...channelIds.map((channelId) => [channelId, 0] as const),
      [design.channelId, 0],
    ]);
    const behind = cachedChannelsBehind(heard, "ada", general.workspaceId, saved);
    expect(behind.channels).toHaveLength(maxCachedChannelsPerPass);
    expect(behind.more).toBe(true);
    expect(behind.channels.some(({ key }) => key.channelId === general.channelId)).toBe(false);
    // Nothing heard past what it knows: nothing to do.
    expect(behind.channels.some(({ key }) => key.channelId === design.channelId)).toBe(false);
    // Exactly as many as a pass takes: none left for another.
    const exactly = new Map(
      channelIds.slice(0, maxCachedChannelsPerPass).map((channelId) => [channelId, 0] as const),
    );
    const all = cachedChannelsBehind(heard, "ada", general.workspaceId, exactly);
    expect(all.channels).toHaveLength(maxCachedChannelsPerPass);
    expect(all.more).toBe(false);
    expect(cachedChangeStep(4, 4, 0)).toBeUndefined();
    expect(cachedChangeStep(1, 4, 0)).toEqual({ kind: "changes", from: 1 });
    // Far behind in numbers is still a page: numbers count toggles.
    expect(cachedChangeStep(0, 100_000, 0)).toEqual({ kind: "changes", from: 0 });
    expect(cachedChangeStep(0, 100_000, maxChangeCatchUpPages - 1)).toEqual({
      kind: "changes",
      from: 0,
    });
    // Only after five pages in a row that each said more follow.
    expect(cachedChangeStep(0, 100_000, maxChangeCatchUpPages)).toEqual({ kind: "drop" });
    expect(cachedChangeStep(4, 4, maxChangeCatchUpPages)).toBeUndefined();
  });

  it("start each pass after the last channel the one before handled, going round", () => {
    const loaded = loadedWith(page(range(1, 2), 2, false));
    const channelIds = Array.from(
      { length: maxCachedChannelsPerPass + 3 },
      (_, index) => `20000000-0000-4000-8000-${String(100 + index).padStart(12, "0")}`,
    );
    const heard = channelIds.reduce(
      (state, channelId) => raiseLatestChange(state, { ...general, channelId }, 4),
      loaded,
    );
    // Saved in another order: the pass goes by id all the same.
    const saved = new Map(channelIds.toReversed().map((channelId) => [channelId, 0] as const));
    const ids = (startAfter?: string) =>
      cachedChannelsBehind(heard, "ada", general.workspaceId, saved, startAfter).channels.map(
        ({ key }) => key.channelId,
      );
    expect(ids()).toEqual(channelIds.slice(0, maxCachedChannelsPerPass));
    // After the tenth: the three left, then round to the first ones.
    const next = ids(channelIds[maxCachedChannelsPerPass - 1]);
    expect(next).toEqual([
      ...channelIds.slice(maxCachedChannelsPerPass),
      ...channelIds.slice(0, maxCachedChannelsPerPass - 3),
    ]);
    // After the last, or a channel no longer there past every id: from the first.
    expect(ids(channelIds.at(-1))).toEqual(channelIds.slice(0, maxCachedChannelsPerPass));
    expect(ids("ffffffff")).toEqual(channelIds.slice(0, maxCachedChannelsPerPass));
  });

  it("move forward only when a channel's saved run knows more, or is gone", () => {
    const handled = [
      { key: { ...general, channelId: "a" }, known: 2 },
      { key: { ...general, channelId: "b" }, known: 5 },
    ];
    const others = [["c", 0] as const];
    // Nothing written (a busy disk, answers it did not expect): no progress.
    expect(cachedPassMovedForward(handled, new Map([["a", 2], ["b", 5], ...others]))).toBe(false);
    expect(cachedPassMovedForward(handled, new Map([["a", 3], ["b", 5], ...others]))).toBe(true);
    // A run dropped, too far behind.
    expect(cachedPassMovedForward(handled, new Map([["a", 2], ...others]))).toBe(true);
    // A read of the runs that failed says nothing moved.
    expect(cachedPassMovedForward(handled, new Map())).toBe(false);
  });

  it("end their pass only on a failure the other channels would meet too", () => {
    for (const reason of ["no-server", "network", "timeout", "unavailable"] as const) {
      expect(endsCachedPass(new ServerUnreachable({ reason }))).toBe(true);
    }
    expect(endsCachedPass(new NotSignedIn({ message: "No." }))).toBe(true);
    expect(endsCachedPass(new WorkspaceNotFound({ message: "No." }))).toBe(true);
    expect(endsCachedPass(new ServerUnreachable({ reason: "unexpected-answer" }))).toBe(false);
    expect(endsCachedPass(new ChannelNotFound({ message: "No." }))).toBe(false);
  });
});

describe("a thread the server did not find", () => {
  it("loads again when a page brings its parent, and not before (#39)", () => {
    const loaded = loadedWith(page(range(1, 3), 3, false));
    const notFound = {
      ...loaded,
      thread: newThread(uuid(5), loaded.channel?.messages ?? [], "not-found"),
    };
    // A page without the parent starts nothing.
    const [catchUp, catchingUp] = startCatchUp(heardAt(notFound, general, 4));
    if (catchUp?.kind !== "after") throw new Error("No catch-up");
    const [none, without] = finishCatchUp(catchingUp, catchUp, {
      kind: "loaded",
      page: page([message(4)], 4, false),
    });
    expect(none).toBeUndefined();
    expect(without.thread?.status).toBe("not-found");
    // The parent arrives (written, or shown, since): the thread asks again.
    const [next, nextLoading] = startCatchUp(heardAt(without, general, 5));
    if (next?.kind !== "after") throw new Error("No catch-up");
    const [again, withParent] = finishCatchUp(nextLoading, next, {
      kind: "loaded",
      page: page([message(5)], 5, false),
    });
    expect(again?.parentMessageId).toBe(uuid(5));
    expect(withParent.thread?.parent?.id).toBe(uuid(5));
  });
});
