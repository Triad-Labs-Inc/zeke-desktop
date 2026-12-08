import { assert, describe, it } from "@effect/vitest";
import type { LiveMentionNotice, LiveMessagesChanged } from "@zeke/shared";
import type { ChannelKey } from "../src/main/channelKey.ts";
import {
  withMarkUnreadFailed,
  withOptimisticMarkUnread,
} from "../src/main/unread/optimisticUnread.ts";
import {
  changeTouchesCounts,
  emptyUnread,
  markTrailingAfter,
  heldNotifyOf,
  onlyWorkspaces,
  readStateOf,
  settleVisit,
  startSequencesRead,
  type UnreadState,
  unreadForView,
  withChannelMessage,
  withChannelNotify,
  withChannelOnScreen,
  withFocus,
  withMarkedUnread,
  withMarkFailed,
  withNotifyConfirmed,
  withNotifyFailed,
  withNotifyPending,
  withNotifySaved,
  withoutChannels,
  withShownPage,
  withReadPosition,
  withSequencesAnswer,
  withUnreadHold,
  workspaceKey,
} from "../src/main/unread/unreadLists.ts";

/** The rules of unread marks, run directly. */

const ada = "ada";
const grace = "grace";
const engine = "engine";
const general = { accountId: ada, workspaceId: engine, channelId: "general" };
const plans = { accountId: ada, workspaceId: engine, channelId: "plans" };

type Answer = {
  readonly channelId: string;
  readonly latestSequence: number;
  readonly lastReadSequence?: number;
  readonly unreadCount?: number;
  readonly mentionCount?: number;
  readonly notifySetting?: "usual" | "all" | "mentions" | "nothing";
};

/** Takes an answer whose request started just now, after every change so far. */
const answerNow = (
  state: UnreadState,
  accountId: string,
  workspaceId: string,
  channels: Parameters<typeof withSequencesAnswer>[3],
) => {
  const [startedAt, started] = startSequencesRead(state);
  return withSequencesAnswer(started, accountId, workspaceId, channels, startedAt);
};

/** A state that knows general and plans of the Engine, as an answer said. */
const known = (
  channels: ReadonlyArray<Answer> = [
    { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
    { channelId: "plans", latestSequence: 0, lastReadSequence: 0, unreadCount: 0 },
  ],
): UnreadState => answerNow(emptyUnread, ada, engine, channels);

/** General as a notes space: nothing unread, read up to 0, `latest` messages long. */
const notes = (latest: number) =>
  known([{ channelId: "general", latestSequence: latest, lastReadSequence: 0, unreadCount: 0 }]);

const fromGrace = (sequence: number) => ({ sequence, authorUserId: grace, inMainList: true });

/** The numbers the marks show for `key`: position, count, counted through. */
const shown = (state: UnreadState, key: ChannelKey) => {
  const channel = readStateOf(state, key);
  return channel === undefined
    ? undefined
    : [channel.lastReadSequence, channel.unreadCount, channel.countedThrough];
};

/** `key` on screen, its page shown and the window focused: where marks happen. */
const watching = (state: UnreadState, key: ChannelKey) =>
  withShownPage(withFocus(withChannelOnScreen(state, key), true), "channel");

describe("a channel-sequences answer", () => {
  it("replaces what was held, and drops a channel it no longer lists", () => {
    const state = answerNow(known(), ada, engine, [
      { channelId: "general", latestSequence: 7, lastReadSequence: 7, unreadCount: 0 },
    ]);
    assert.deepStrictEqual(shown(state, general), [7, 0, 7]);
    assert.isUndefined(readStateOf(state, plans));
  });

  it("gives no read state to a channel it says nothing about (a server from before)", () => {
    const state = known([{ channelId: "general", latestSequence: 5 }]);
    assert.isUndefined(readStateOf(state, general));
    assert.isUndefined(settleVisit(watching(state, general)).mark);
  });

  it("gives way to a notice counted after it was read", () => {
    const counted = withChannelMessage(known(), general, fromGrace(6), ada).state;
    const state = answerNow(counted, ada, engine, [
      { channelId: "general", latestSequence: 5, lastReadSequence: 4, unreadCount: 1 },
    ]);
    assert.deepStrictEqual(shown(state, general), [4, 3, 6]);
  });

  it("gives way to a mark made here still waiting at the same sequence", () => {
    const marked = settleVisit(watching(known(), general)).state;
    const state = answerNow(marked, ada, engine, [
      { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
    ]);
    assert.strictEqual(readStateOf(state, general)?.unreadCount, 0);
  });
});

describe("a ChannelMessage notice", () => {
  it("counts someone else's message in the main list once", () => {
    let state = known();
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    state = withChannelMessage(state, general, fromGrace(4), ada).state;
    assert.deepStrictEqual(shown(state, general), [3, 3, 6]);
  });

  it("moves the count on without counting the person's own or a plain reply", () => {
    let state = known();
    for (const notice of [
      { sequence: 6, authorUserId: ada, inMainList: true },
      { sequence: 7, authorUserId: grace, inMainList: false },
    ]) {
      const next = withChannelMessage(state, general, notice, ada);
      assert.isFalse(next.needsReload);
      state = next.state;
    }
    assert.deepStrictEqual(shown(state, general), [3, 2, 7]);
  });

  it("asks about a notice that does not say who wrote it, without moving, so the real one still counts", () => {
    const before = known();
    const unknown = withChannelMessage(before, general, { sequence: 6 }, ada);
    assert.isTrue(unknown.needsReload);
    assert.deepStrictEqual(shown(unknown.state, general), [3, 2, 5]);
    const real = withChannelMessage(unknown.state, general, fromGrace(6), ada);
    assert.deepStrictEqual(shown(real.state, general), [3, 3, 6]);
  });

  it("counts a deleted author as someone else, and stops at the cap", () => {
    let state = known([
      { channelId: "general", latestSequence: 5, lastReadSequence: 0, unreadCount: 99 },
    ]);
    state = withChannelMessage(state, general, { ...fromGrace(6), authorUserId: null }, ada).state;
    state = withChannelMessage(state, general, fromGrace(7), ada).state;
    assert.strictEqual(readStateOf(state, general)?.unreadCount, 100);
  });

  it("never asks for the channel on screen it does not know: one only viewed hears every message", () => {
    const viewed = { ...general, channelId: "viewed" };
    const state = withChannelOnScreen(known(), viewed);
    const next = withChannelMessage(state, viewed, fromGrace(1), ada);
    assert.isFalse(next.needsReload);
    assert.strictEqual(next.state, state);
  });

  it("asks again after a gap, or for a channel it does not know", () => {
    const gap = withChannelMessage(known(), general, fromGrace(9), ada);
    assert.isTrue(gap.needsReload);
    assert.strictEqual(readStateOf(gap.state, general)?.unreadCount, 3);
    const before = known();
    const unknown = withChannelMessage(
      before,
      { ...general, channelId: "joined-since" },
      fromGrace(1),
      ada,
    );
    assert.isTrue(unknown.needsReload);
    assert.strictEqual(unknown.state, before);
    // Nothing to ask about a message that would not count, or a workspace never answered.
    assert.isFalse(
      withChannelMessage(known(), { ...general, channelId: "x" }, { sequence: 1 }, ada).needsReload,
    );
    assert.isFalse(withChannelMessage(emptyUnread, general, fromGrace(1), ada).needsReload);
  });
});

describe("a read position from the server", () => {
  it("clears a count it covers, and asks again for one it leaves", () => {
    const covered = withReadPosition(known(), general, 5);
    assert.isFalse(covered.needsReload);
    assert.deepStrictEqual(shown(covered.state, general), [5, 0, 5]);
    const partly = withReadPosition(known(), general, 4);
    assert.isTrue(partly.needsReload);
    assert.strictEqual(readStateOf(partly.state, general)?.lastReadSequence, 4);
    // Older than what is held: nothing.
    const before = known();
    const older = withReadPosition(before, general, 2);
    assert.deepStrictEqual(shown(older.state, general), shown(before, general));
    assert.isFalse(older.needsReload);
  });

  it("asks again when a mark's answer stops short of what was counted since it was posted", () => {
    let state = settleVisit(watching(known(), general)).state;
    // The person moved on; Grace wrote twice more meanwhile.
    state = withChannelOnScreen(state, plans);
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    state = withChannelMessage(state, general, fromGrace(7), ada).state;
    const answered = withReadPosition(state, general, 5);
    assert.isTrue(answered.needsReload);
    assert.deepStrictEqual(shown(answered.state, general), [5, 2, 7]);
  });
});

describe("marking read", () => {
  it("happens only with focus and the channel's page shown, and draws the line from the position before", () => {
    const onScreen = withChannelOnScreen(known(), general);
    assert.isUndefined(settleVisit(onScreen).mark);
    assert.isUndefined(settleVisit(withFocus(onScreen, true)).mark);
    assert.isUndefined(settleVisit(withShownPage(onScreen, "channel")).mark);
    const settled = settleVisit(watching(known(), general));
    assert.deepStrictEqual(settled.mark, { key: general, sequence: 5 });
    assert.deepStrictEqual(shown(settled.state, general), [5, 0, 5]);
    assert.deepStrictEqual(unreadForView(settled.state).newLine, { ...general, afterSequence: 3 });
  });

  it("is undone when it fails, and posted again only at the next trigger", () => {
    const settled = settleVisit(watching(known(), general));
    const failed = withMarkFailed(settled.state, general);
    assert.deepStrictEqual(shown(failed, general), [3, 2, 5]);
    // Settling again is no trigger: no loop.
    assert.isUndefined(settleVisit(failed).mark);
    // Each trigger lets it post again.
    const triggers = [
      withFocus(withFocus(failed, false), true),
      withShownPage(withShownPage(failed, "other"), "channel"),
      withChannelMessage(failed, general, fromGrace(6), ada).state,
      answerNow(failed, ada, engine, [
        { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
      ]),
      withChannelOnScreen(withChannelOnScreen(failed, plans), general),
    ];
    for (const trigger of triggers) {
      assert.isDefined(settleVisit(trigger).mark);
    }
  });

  it("gives back what several marks took when they fail, and confirms them when answered", () => {
    let state = settleVisit(watching(known(), general)).state;
    state = settleVisit(withChannelMessage(state, general, fromGrace(6), ada).state).state;
    assert.deepStrictEqual(shown(state, general), [6, 0, 6]);
    assert.deepStrictEqual(shown(withMarkFailed(state, general), general), [3, 3, 6]);
    const confirmed = withReadPosition(state, general, 6).state;
    assert.deepStrictEqual(shown(withMarkFailed(confirmed, general), general), [6, 0, 6]);
  });

  it("reads a message that arrives while the person watches at once, with no line", () => {
    const read = known([
      { channelId: "general", latestSequence: 5, lastReadSequence: 5, unreadCount: 0 },
    ]);
    let state = settleVisit(watching(read, general)).state;
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    const settled = settleVisit(state);
    assert.deepStrictEqual(settled.mark, { key: general, sequence: 6 });
    assert.isNull(unreadForView(settled.state).newLine);
  });

  it(`marks a position trailing by ${markTrailingAfter} with nothing unread, so the server's count stays short`, () => {
    assert.isUndefined(settleVisit(watching(notes(markTrailingAfter - 1), general)).mark);
    const settled = settleVisit(watching(notes(markTrailingAfter), general));
    assert.deepStrictEqual(settled.mark, { key: general, sequence: markTrailingAfter });
    assert.isNull(unreadForView(settled.state).newLine);
    // Once marked, settling again posts nothing more.
    assert.isUndefined(settleVisit(settled.state).mark);
  });

  it("draws a line when focus comes back to unread messages, and keeps the first line", () => {
    const read = known([
      { channelId: "general", latestSequence: 5, lastReadSequence: 5, unreadCount: 0 },
    ]);
    let state = settleVisit(watching(read, general)).state;
    state = withFocus(state, false);
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    assert.isUndefined(settleVisit(state).mark);
    state = settleVisit(withFocus(state, true)).state;
    assert.strictEqual(unreadForView(state).newLine?.afterSequence, 5);
    state = withFocus(state, false);
    state = withChannelMessage(state, general, fromGrace(7), ada).state;
    state = settleVisit(withFocus(state, true)).state;
    assert.strictEqual(unreadForView(state).newLine?.afterSequence, 5);
  });

  it("ends its line when another channel comes on screen, and starts afresh on return", () => {
    let state = settleVisit(watching(known(), general)).state;
    assert.isNotNull(unreadForView(state).newLine);
    state = settleVisit(withChannelOnScreen(state, plans)).state;
    assert.isNull(unreadForView(state).newLine);
    state = settleVisit(withChannelOnScreen(state, general)).state;
    assert.isNull(unreadForView(state).newLine);
    assert.strictEqual(withChannelOnScreen(state, general), state);
  });

  it("waits for the read state of a channel opened before it was known", () => {
    let state = watching(emptyUnread, general);
    assert.isUndefined(settleVisit(state).mark);
    state = answerNow(state, ada, engine, [
      { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
    ]);
    const settled = settleVisit(state);
    assert.deepStrictEqual(settled.mark, { key: general, sequence: 5 });
    assert.strictEqual(unreadForView(settled.state).newLine?.afterSequence, 3);
  });

  it("never marks a channel only viewed, which has no read state", () => {
    const viewed = { ...general, channelId: "viewed" };
    const settled = settleVisit(watching(known(), viewed));
    assert.isUndefined(settled.mark);
    assert.isNull(unreadForView(settled.state).newLine);
  });
});

const mentionsOf = (state: UnreadState, key: ChannelKey) => readStateOf(state, key)?.mentionCount;

/** Grace's message `sequence`, mentioning as `mentions` says. */
const mentioning = (
  sequence: number,
  mentions: { userIds?: ReadonlyArray<string>; channel?: boolean; here?: boolean },
  extra: { authorUserId?: string; inMainList?: boolean } = {},
) => ({
  ...fromGrace(sequence),
  ...extra,
  mentions: { userIds: [], channel: false, here: false, ...mentions },
});

/** General watched and read through 5, the line decided. */
const readAndWatched = () => settleVisit(watching(known(), general)).state;

describe("marking unread", () => {
  const toThree = { lastReadSequence: 3, latestSequence: 5, unreadCount: 2, mentionCount: 1 };

  it("moves the position back to the server's, with its counts, and draws the line above the message", () => {
    const { state } = withMarkedUnread(readAndWatched(), general, toThree, true);
    assert.deepStrictEqual(shown(state, general), [3, 2, 5]);
    assert.strictEqual(readStateOf(state, general)?.confirmedReadSequence, 3);
    assert.strictEqual(readStateOf(state, general)?.mentionCount, 1);
    const view = unreadForView(state);
    assert.deepStrictEqual(view.newLine, { ...general, afterSequence: 3 });
    assert.deepStrictEqual(view.workspaces[0]?.channels, [
      { channelId: "general", unreadCount: 2, mentionCount: 1 },
    ]);
  });

  it("holds the channel on screen unread: no focus, page or new message marks it read", () => {
    let state = withMarkedUnread(readAndWatched(), general, toThree, true).state;
    assert.isUndefined(settleVisit(state).mark);
    state = withFocus(withFocus(state, false), true);
    state = withShownPage(withShownPage(state, "other"), "channel");
    assert.isUndefined(settleVisit(state).mark);
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    const settled = settleVisit(state);
    assert.isUndefined(settled.mark);
    assert.deepStrictEqual(shown(settled.state, general), [3, 3, 6]);
    // The line stays above the marked message.
    assert.strictEqual(unreadForView(settled.state).newLine?.afterSequence, 3);
  });

  it("ends the hold when the person sends a message there, or leaves and comes back", () => {
    const held = withMarkedUnread(readAndWatched(), general, toThree, true).state;
    const sent = withChannelMessage(held, general, { ...fromGrace(6), authorUserId: ada }, ada);
    const afterSend = settleVisit(sent.state);
    assert.deepStrictEqual(afterSend.mark, { key: general, sequence: 6 });
    // A late notice of the person's own message from before the mark does not.
    const late = withChannelMessage(held, general, { ...fromGrace(5), authorUserId: ada }, ada);
    assert.isUndefined(settleVisit(late.state).mark);
    // Nor their reply only in a thread, nor a notice that does not say where it is.
    for (const notice of [
      { sequence: 6, authorUserId: ada, inMainList: false },
      { sequence: 6, authorUserId: ada },
    ]) {
      assert.isUndefined(settleVisit(withChannelMessage(held, general, notice, ada).state).mark);
    }
    // Someone else's message does not.
    assert.isUndefined(
      settleVisit(withChannelMessage(held, general, fromGrace(6), ada).state).mark,
    );
    const back = withChannelOnScreen(withChannelOnScreen(held, plans), general);
    const settled = settleVisit(back);
    assert.deepStrictEqual(settled.mark, { key: general, sequence: 5 });
    // A new visit decides its own line, from the position marked.
    assert.strictEqual(unreadForView(settled.state).newLine?.afterSequence, 3);
  });

  it("holds before the server answers, and lets go when the mark could not be made", () => {
    const watched = readAndWatched();
    const held = withUnreadHold(watched, general, true);
    const unread = withChannelMessage(held, general, fromGrace(6), ada).state;
    assert.isUndefined(settleVisit(unread).mark);
    const released = withUnreadHold(unread, general, false);
    assert.deepStrictEqual(settleVisit(released).mark, { key: general, sequence: 6 });
    // Only the channel on screen holds.
    assert.strictEqual(withUnreadHold(watched, plans, true), watched);
  });

  it("from another computer, holds the channel on screen here too, and only counts one not on screen", () => {
    const watched = readAndWatched();
    const elsewhere = withMarkedUnread(
      watched,
      plans,
      { lastReadSequence: 0, latestSequence: 0, unreadCount: 0, mentionCount: 0 },
      true,
    ).state;
    assert.deepStrictEqual(elsewhere.visit, watched.visit);
    const onScreen = withMarkedUnread(watched, general, toThree, true).state;
    assert.isUndefined(settleVisit(onScreen).mark);
  });

  it("asks again when the server counted less than what was counted here", () => {
    let state = readAndWatched();
    state = withChannelMessage(state, general, fromGrace(6), ada).state;
    const marked = withMarkedUnread(state, general, toThree, true);
    assert.isTrue(marked.needsReload);
    assert.deepStrictEqual(shown(marked.state, general), [3, 2, 6]);
    assert.isFalse(withMarkedUnread(readAndWatched(), general, toThree, true).needsReload);
  });

  it("is not undone by an answer whose request started before it, but is by one after", () => {
    const [startedAt, started] = startSequencesRead(readAndWatched());
    const marked = withMarkedUnread(started, general, toThree, true).state;
    const stale = withSequencesAnswer(
      marked,
      ada,
      engine,
      [{ channelId: "general", latestSequence: 5, lastReadSequence: 5, unreadCount: 0 }],
      startedAt,
    );
    assert.deepStrictEqual(shown(stale, general), [3, 2, 5]);
    const fresh = answerNow(marked, ada, engine, [
      { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
    ]);
    assert.deepStrictEqual(shown(fresh, general), [3, 2, 5]);
  });

  it("changes nothing for a channel the state does not know", () => {
    const state = readAndWatched();
    const other = { ...general, channelId: "elsewhere" };
    assert.deepStrictEqual(withMarkedUnread(state, other, toThree, true), {
      state,
      needsReload: false,
    });
  });
});

/** Ada's own message in the main list. */
const ownMessage = (sequence: number) => ({ ...fromGrace(sequence), authorUserId: ada });

/** Whether the visit on screen is held unread. */
const isHeld = (state: UnreadState) => state.visit?.holdUnread;

describe("a mark unread made here, taken from its answer or echo", () => {
  const toThree = { lastReadSequence: 3, latestSequence: 5, unreadCount: 2, mentionCount: 1 };

  it("keeps the hold started when it was made, and draws the line above the message", () => {
    const held = withUnreadHold(readAndWatched(), general, true);
    const { state } = withMarkedUnread(held, general, toThree, false);
    assert.isTrue(isHeld(state));
    assert.strictEqual(unreadForView(state).newLine?.afterSequence, 3);
    assert.isUndefined(settleVisit(state).mark);
  });

  it("starts no hold once Ada sent a message there", () => {
    const held = withUnreadHold(readAndWatched(), general, true);
    const read = settleVisit(withChannelMessage(held, general, ownMessage(6), ada).state);
    assert.isFalse(isHeld(read.state));
    const late = withMarkedUnread(read.state, general, toThree, false);
    assert.isFalse(isHeld(late.state));
    assert.isTrue(late.needsReload);
    // The settle that follows every change marks it read again.
    assert.deepStrictEqual(settleVisit(late.state).mark, { key: general, sequence: 6 });
  });

  it("starts no hold once Ada left and came back", () => {
    let state = withUnreadHold(readAndWatched(), general, true);
    state = settleVisit(withChannelOnScreen(withChannelOnScreen(state, plans), general)).state;
    assert.isFalse(isHeld(state));
    const late = withMarkedUnread(state, general, toThree, false);
    assert.isFalse(isHeld(late.state));
    const settled = settleVisit(late.state);
    assert.deepStrictEqual(settled.mark, { key: general, sequence: 5 });
    assert.deepStrictEqual(shown(settled.state, general), [5, 0, 5]);
  });

  it("shows the channel unread when Ada left it before the answer came", () => {
    const state = withChannelOnScreen(withUnreadHold(readAndWatched(), general, true), plans);
    const late = withMarkedUnread(state, general, toThree, false);
    assert.deepStrictEqual(shown(late.state, general), [3, 2, 5]);
    assert.deepStrictEqual(unreadForView(late.state).workspaces[0]?.channels, [
      { channelId: "general", unreadCount: 2, mentionCount: 1 },
    ]);
  });
});

describe("mentions", () => {
  it("take the answer's count, none from a server that sends none", () => {
    const state = known([
      {
        channelId: "general",
        latestSequence: 5,
        lastReadSequence: 3,
        unreadCount: 2,
        mentionCount: 1,
      },
      { channelId: "plans", latestSequence: 2, lastReadSequence: 0, unreadCount: 2 },
    ]);
    assert.strictEqual(mentionsOf(state, general), 1);
    assert.strictEqual(mentionsOf(state, plans), 0);
  });

  it("count one for the person named or <!channel>, never for their own message, and ask for <!here>", () => {
    let state = known();
    let next = withChannelMessage(state, general, mentioning(6, { userIds: [ada] }), ada);
    assert.isFalse(next.needsReload);
    state = next.state;
    next = withChannelMessage(state, general, mentioning(7, { channel: true }), ada);
    state = next.state;
    // Someone else named, or her own message: no count.
    state = withChannelMessage(state, general, mentioning(8, { userIds: [grace] }), ada).state;
    state = withChannelMessage(
      state,
      general,
      mentioning(9, { channel: true }, { authorUserId: ada }),
      ada,
    ).state;
    assert.strictEqual(mentionsOf(state, general), 2);
    // A plain reply mentioning her counts as a mention, not as unread.
    state = withChannelMessage(
      state,
      general,
      mentioning(10, { userIds: [ada] }, { inMainList: false }),
      ada,
    ).state;
    assert.deepStrictEqual(shown(state, general), [3, 5, 10]);
    assert.strictEqual(mentionsOf(state, general), 3);
    // <!here>: only the server knows whether she was online.
    const here = withChannelMessage(state, general, mentioning(11, { here: true }), ada);
    assert.isTrue(here.needsReload);
    assert.strictEqual(mentionsOf(here.state, general), 3);
    // ... unless she was named too, which counts already.
    const both = withChannelMessage(
      state,
      general,
      mentioning(11, { here: true, userIds: [ada] }),
      ada,
    );
    assert.isFalse(both.needsReload);
    // A channel not known asks when it would count a mention.
    const elsewhere = { ...general, channelId: "elsewhere" };
    assert.isTrue(
      withChannelMessage(
        state,
        elsewhere,
        mentioning(1, { userIds: [ada] }, { inMainList: false }),
        ada,
      ).needsReload,
    );
  });

  it("are cleared by a mark, which the channel on screen gets for a mention alone, and come back when it fails", () => {
    const state = known([
      {
        channelId: "general",
        latestSequence: 5,
        lastReadSequence: 5,
        unreadCount: 0,
        mentionCount: 1,
      },
    ]);
    const settled = settleVisit(watching(state, general));
    assert.deepStrictEqual(settled.mark, { key: general, sequence: 5 });
    assert.strictEqual(mentionsOf(settled.state, general), 0);
    // No "NEW" line for a mention in a reply.
    assert.isNull(settled.state.visit?.newAfterSequence);
    const failed = withMarkFailed(settled.state, general);
    assert.strictEqual(mentionsOf(failed, general), 1);
    // A read position past what was counted clears them; one short of it asks.
    assert.strictEqual(mentionsOf(withReadPosition(state, general, 5).state, general), 0);
    const counted = withChannelMessage(
      state,
      general,
      mentioning(6, { userIds: [ada] }),
      ada,
    ).state;
    const short = withReadPosition(
      withChannelMessage(counted, general, mentioning(7, { userIds: [ada] }), ada).state,
      general,
      6,
    );
    assert.isTrue(short.needsReload);
  });

  it("show in the view beside the unread count, a channel with only mentions included", () => {
    const state = known([
      {
        channelId: "general",
        latestSequence: 5,
        lastReadSequence: 5,
        unreadCount: 0,
        mentionCount: 2,
      },
      { channelId: "plans", latestSequence: 2, lastReadSequence: 0, unreadCount: 2 },
    ]);
    assert.deepStrictEqual(unreadForView(state).workspaces[0]?.channels, [
      { channelId: "general", unreadCount: 0, mentionCount: 2 },
      { channelId: "plans", unreadCount: 2, mentionCount: 0 },
    ]);
  });
});

/** Channel `key`'s own setting as `heldNotifyOf` knows it, or what it says instead. */
const notifyOf = (state: UnreadState, key: ChannelKey) => {
  const held = heldNotifyOf(state, key);
  return held.kind === "held" ? held.setting : held.kind;
};

describe("a channel's own notification setting", () => {
  it("comes from each answer, `usual` when it says none, and from the notice", () => {
    const state = known([
      { channelId: "general", latestSequence: 1, lastReadSequence: 1, unreadCount: 0 },
      {
        channelId: "plans",
        latestSequence: 1,
        lastReadSequence: 1,
        unreadCount: 0,
        notifySetting: "nothing",
      },
    ]);
    assert.strictEqual(notifyOf(state, general), "usual");
    assert.strictEqual(notifyOf(state, plans), "nothing");
    assert.strictEqual(notifyOf(withChannelNotify(state, plans, "all"), plans), "all");
    // A channel the answer does not list is one the person is not known to
    // be in, and a notice for it changes nothing; a workspace no answer
    // came for is not known at all.
    const other = { ...plans, channelId: "other" };
    assert.strictEqual(notifyOf(state, other), "not-in-channel");
    assert.strictEqual(withChannelNotify(state, other, "all"), state);
    assert.strictEqual(
      notifyOf(state, { ...plans, workspaceId: "compilers" }),
      "workspace-not-known",
    );
  });

  it("shows a change made here at once, until the server answers or refuses", () => {
    const pending = withNotifyPending(known(), plans, "nothing");
    assert.strictEqual(notifyOf(pending, plans), "nothing");
    // An answer read meanwhile keeps the change on screen.
    const answered = answerNow(pending, ada, engine, [
      { channelId: "plans", latestSequence: 0, lastReadSequence: 0, unreadCount: 0 },
    ]);
    assert.strictEqual(notifyOf(answered, plans), "nothing");
    assert.strictEqual(
      notifyOf(withNotifySaved(pending, plans, "nothing", "nothing"), plans),
      "nothing",
    );
    assert.isUndefined(
      readStateOf(withNotifySaved(pending, plans, "nothing", "nothing"), plans)?.pendingNotify,
    );
    assert.strictEqual(notifyOf(withNotifyFailed(pending, plans, "nothing"), plans), "usual");
    // A newer change made while the first was out stays.
    const newer = withNotifyPending(pending, plans, "all");
    assert.strictEqual(notifyOf(withNotifyFailed(newer, plans, "nothing"), plans), "all");
    assert.strictEqual(notifyOf(withNotifySaved(newer, plans, "nothing", "nothing"), plans), "all");
    // The room's notice of the very change ends it.
    assert.isUndefined(readStateOf(withChannelNotify(newer, plans, "all"), plans)?.pendingNotify);
  });

  it("comes from an answer that is older for the counts, a change still out here kept", () => {
    // A notice counted past the answer's latest: the answer is older for the counts.
    const counted = withChannelMessage(known(), plans, fromGrace(1), ada).state;
    const olderAnswer = [
      { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
      {
        channelId: "plans",
        latestSequence: 0,
        lastReadSequence: 0,
        unreadCount: 0,
        notifySetting: "nothing" as const,
      },
    ];
    const muted = answerNow(counted, ada, engine, olderAnswer);
    assert.deepStrictEqual(shown(muted, plans), [0, 1, 1], "the count held stays");
    assert.strictEqual(notifyOf(muted, plans), "nothing", "the mute made elsewhere is taken");
    const pending = withNotifyPending(counted, plans, "all");
    assert.strictEqual(
      notifyOf(answerNow(pending, ada, engine, olderAnswer), plans),
      "all",
      "a change of this computer's still out keeps showing",
    );
  });

  it("comes only from an answer whose request started after the latest confirmed change", () => {
    const unmuted = [
      { channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 },
      { channelId: "plans", latestSequence: 0, lastReadSequence: 0, unreadCount: 0 },
    ];
    const muted = [unmuted[0]!, { ...unmuted[1]!, notifySetting: "nothing" as const }];
    // A catch-up starts, reading the setting before the mute...
    const [before, catchingUp] = startSequencesRead(known());
    // ...this computer mutes #plans, and the server's answer confirms it...
    const saved = withNotifyConfirmed(
      withNotifySaved(withNotifyPending(catchingUp, plans, "nothing"), plans, "nothing", "nothing"),
      ada,
      engine,
    );
    // ...then the catch-up's answer lands: its counts count, its setting does not.
    const late = withSequencesAnswer(saved, ada, engine, unmuted, before);
    assert.strictEqual(notifyOf(late, plans), "nothing");
    assert.deepStrictEqual(shown(late, general), [3, 2, 5]);
    // An answer started after the change brings the server's setting.
    const [after, reloading] = startSequencesRead(late);
    assert.strictEqual(
      notifyOf(withSequencesAnswer(reloading, ada, engine, muted, after), plans),
      "nothing",
    );
    assert.strictEqual(
      notifyOf(withSequencesAnswer(reloading, ada, engine, unmuted, after), plans),
      "usual",
      "an unmute made since, read by a request started after",
    );
  });

  it("orders another computer's change, by its notice, the same way", () => {
    const [before, catchingUp] = startSequencesRead(known());
    const noticed = withNotifyConfirmed(withChannelNotify(catchingUp, plans, "all"), ada, engine);
    const answer = [{ channelId: "plans", latestSequence: 0, lastReadSequence: 0, unreadCount: 0 }];
    assert.strictEqual(
      notifyOf(withSequencesAnswer(noticed, ada, engine, answer, before), plans),
      "all",
    );
    // Another workspace's change does not hold this one's answers back.
    const elsewhere = withNotifyConfirmed(catchingUp, ada, "compilers");
    const plansMuted = [{ ...answer[0]!, notifySetting: "nothing" as const }];
    assert.strictEqual(
      notifyOf(withSequencesAnswer(elsewhere, ada, engine, plansMuted, before), plans),
      "nothing",
    );
  });

  it("is in the view only when it is not `usual`, a muted channel counted as any other", () => {
    let state = withNotifyPending(known(), plans, "nothing");
    state = withChannelMessage(state, plans, fromGrace(1), ada).state;
    const [workspace] = unreadForView(state).workspaces;
    assert.deepStrictEqual(workspace?.notifySettings, [{ channelId: "plans", setting: "nothing" }]);
    assert.deepStrictEqual(
      workspace?.channels.find((channel) => channel.channelId === "plans")?.unreadCount,
      1,
    );
  });
});

describe("the view", () => {
  it("lists only unread channels, drops a channel that left the list, and a workspace that left", () => {
    let state = known();
    state = answerNow(state, ada, "compilers", [
      { channelId: "c-general", latestSequence: 1, lastReadSequence: 1, unreadCount: 0 },
    ]);
    assert.deepStrictEqual(unreadForView(state).workspaces, [
      {
        accountId: ada,
        workspaceId: engine,
        channels: [{ channelId: "general", unreadCount: 2, mentionCount: 0 }],
        notifySettings: [],
      },
      { accountId: ada, workspaceId: "compilers", channels: [], notifySettings: [] },
    ]);
    const left = withoutChannels(state, ada, engine, ["general"]);
    assert.deepStrictEqual(unreadForView(left).workspaces[0]?.channels, []);
    assert.strictEqual(withoutChannels(left, ada, engine, ["general"]), left);
    const kept = onlyWorkspaces(state, new Set([workspaceKey(ada, engine)]));
    assert.lengthOf(unreadForView(kept).workspaces, 1);
    assert.strictEqual(onlyWorkspaces(kept, new Set([workspaceKey(ada, engine)])), kept);
  });
});

const change = (extra: Partial<LiveMessagesChanged> = {}): LiveMessagesChanged => ({
  _tag: "MessagesChanged",
  channelId: "general",
  change: 4,
  ...extra,
});
const mentioned = (mentions: LiveMentionNotice) =>
  change({
    message: { messageId: "m", sequence: 2, authorUserId: grace, inMainList: true },
    mentions,
  });

/** Whether `notice` asks for general's counts; general is read up to 3 of 5. */
const touches = (notice: LiveMessagesChanged, state: UnreadState = known()) =>
  changeTouchesCounts(state, general, notice, ada);
const deleting = (deletedSequence: number) =>
  change({ countsChanged: true, mentionsRemoved: true, deletedSequence });

describe("Whether a notice of changed messages asks for the counts again", () => {
  it("yes when it may have added a mention of the person, or took one away", () => {
    assert.isTrue(touches(mentioned({ userIds: [ada], channel: false, here: false })));
    assert.isTrue(touches(mentioned({ userIds: [], channel: true, here: false })));
    assert.isTrue(touches(mentioned({ userIds: [], channel: false, here: true })));
    assert.isTrue(touches(change({ mentionsRemoved: true })));
  });

  it("yes for a delete that may have changed a count, whoever's", () => {
    assert.isTrue(touches(change({ countsChanged: true })));
    assert.isTrue(touches(change({ countsChanged: true, mentionsRemoved: true })));
  });

  it("for a delete that names its sequence, only when it is past the read position held", () => {
    assert.isTrue(touches(deleting(4)));
    assert.isTrue(touches(deleting(5)));
    assert.isFalse(touches(deleting(3)));
    assert.isFalse(touches(deleting(1)));
    // Muted: mentions still count past the position only, so the same.
    const muted = known([
      {
        channelId: "general",
        latestSequence: 5,
        lastReadSequence: 3,
        unreadCount: 2,
        notifySetting: "nothing",
      },
    ]);
    assert.isFalse(touches(deleting(3), muted));
    assert.isTrue(touches(deleting(4), muted));
    // A mark not yet confirmed does not count: a failed one gives its counts back.
    const marking = settleVisit(watching(known(), general)).state;
    assert.strictEqual(readStateOf(marking, general)?.lastReadSequence, 5);
    assert.isTrue(touches(deleting(4), marking));
  });

  it("for a delete in a channel with no read state, as a new message of it would", () => {
    const first = deleting(1);
    const other = { ...general, channelId: "joined-since" };
    assert.isTrue(changeTouchesCounts(known(), other, first, ada));
    // Only viewed, on screen: it counts nothing.
    assert.isFalse(changeTouchesCounts(withChannelOnScreen(known(), other), other, first, ada));
    // A workspace with no read state yet: its first answer brings the counts.
    assert.isFalse(changeTouchesCounts(emptyUnread, general, first, ada));
  });

  it("no for a mention of someone else only, or a change with no mention", () => {
    assert.isFalse(touches(mentioned({ userIds: [grace], channel: false, here: false })));
    assert.isFalse(touches(change()));
    assert.isFalse(touches(change({ mentionsRemoved: false })));
    // A delete of a plain reply that named nobody.
    assert.isFalse(touches(change({ countsChanged: false })));
  });
});

describe("Optimistic mark unread", () => {
  it("updates unread count and NEW line immediately, ignores superseded answers, and rolls back on failure", () => {
    const base = settleVisit(
      watching(
        known([{ channelId: "general", latestSequence: 5, lastReadSequence: 5, unreadCount: 0 }]),
        general,
      ),
    ).state;
    assert.strictEqual(readStateOf(base, general)?.unreadCount, 0);
    assert.isNull(unreadForView(base).newLine);

    const opt1 = withOptimisticMarkUnread(base, general, "m1", {
      lastReadSequence: 3,
      unreadCount: 2,
      mentionCount: 1,
    });
    assert.strictEqual(readStateOf(opt1, general)?.unreadCount, 2);
    assert.strictEqual(readStateOf(opt1, general)?.mentionCount, 1);
    assert.deepStrictEqual(unreadForView(opt1).newLine, { ...general, afterSequence: 3 });

    // A second optimistic mark unread supersedes m1 while preserving base's rollback snapshot.
    const opt2 = withOptimisticMarkUnread(opt1, general, "m2", {
      lastReadSequence: 1,
      unreadCount: 4,
      mentionCount: 1,
    });
    assert.strictEqual(readStateOf(opt2, general)?.unreadCount, 4);
    assert.deepStrictEqual(unreadForView(opt2).newLine, { ...general, afterSequence: 1 });

    // Stale answer for m1 does not overwrite m2's optimistic UI, but marks superseded so failing m2 reloads.
    const staleAnswer = withMarkedUnread(
      opt2,
      general,
      { lastReadSequence: 3, unreadCount: 2, mentionCount: 1, latestSequence: 5 },
      false,
      "m1",
    );
    assert.strictEqual(readStateOf(staleAnswer.state, general)?.unreadCount, 4);
    assert.deepStrictEqual(unreadForView(staleAnswer.state).newLine, {
      ...general,
      afterSequence: 1,
    });
    assert.isTrue(readStateOf(staleAnswer.state, general)?.pendingUnreadMark?.confirmedSuperseded);
    const staleFail = withMarkUnreadFailed(staleAnswer.state, general, "m1");
    assert.strictEqual(staleFail.state, staleAnswer.state);

    // Failure for m2 rolls back UI and requests a reload because m1 moved the server.
    const rolledBack = withMarkUnreadFailed(staleAnswer.state, general, "m2");
    assert.strictEqual(readStateOf(rolledBack.state, general)?.unreadCount, 0);
    assert.strictEqual(readStateOf(rolledBack.state, general)?.mentionCount, 0);
    assert.isNull(unreadForView(rolledBack.state).newLine);
    assert.isFalse(rolledBack.state.visit?.holdUnread);
    assert.isTrue(rolledBack.needsReload);
  });

  it("shields pending optimistic mark-unread from in-flight sequences, read confirmations, and read failures, while honoring external marks", () => {
    const base = settleVisit(
      watching(
        known([{ channelId: "general", latestSequence: 5, lastReadSequence: 3, unreadCount: 2 }]),
        general,
      ),
    ).state;
    // base now has an in-flight read mark (hiddenUnread = 2, unreadCount = 0).
    const opt = withOptimisticMarkUnread(base, general, "m1", {
      lastReadSequence: 2,
      unreadCount: 3,
      mentionCount: 1,
    });
    // A newer channel-sequences answer started after opt must not clobber optimistic counts while pending.
    const [order, started] = startSequencesRead(opt);
    const afterSeq = withSequencesAnswer(
      started,
      ada,
      engine,
      [{ channelId: "general", latestSequence: 5, lastReadSequence: 5, unreadCount: 0 }],
      order,
    );
    assert.strictEqual(readStateOf(afterSeq, general)?.unreadCount, 3);
    assert.strictEqual(readStateOf(afterSeq, general)?.mentionCount, 1);

    // An in-flight read confirmation or failure must not clobber optimistic counts either.
    const afterRead = withReadPosition(afterSeq, general, 5);
    assert.strictEqual(readStateOf(afterRead.state, general)?.unreadCount, 3);
    const afterReadFail = withMarkFailed(opt, general);
    assert.strictEqual(readStateOf(afterReadFail, general)?.unreadCount, 3);
    // And if m1 then fails, the failed earlier read mark's hiddenUnread is restored into unreadCount.
    const afterBothFail = withMarkUnreadFailed(afterReadFail, general, "m1");
    assert.strictEqual(readStateOf(afterBothFail.state, general)?.unreadCount, 2);

    // An external mark-unread from another computer (startsHold = true) is never dropped.
    const afterExternal = withMarkedUnread(
      opt,
      general,
      { lastReadSequence: 1, unreadCount: 4, mentionCount: 0, latestSequence: 5 },
      true,
      "other-device-mark",
    );
    assert.strictEqual(readStateOf(afterExternal.state, general)?.unreadCount, 4);
    assert.isUndefined(readStateOf(afterExternal.state, general)?.pendingUnreadMark);
  });
});
