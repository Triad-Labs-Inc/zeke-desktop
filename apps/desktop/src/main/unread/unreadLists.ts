import type {
  ChannelSequence,
  ChannelUnreadPosition,
  LiveMessagesChanged,
  ShownPage,
  UnreadView,
} from "@zeke/shared";
import { type ChannelNotify, defaultChannelNotify } from "@zeke/shared/notifySettings";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { type ChannelKey, isSameChannel } from "../channelKey.ts";
import type { PendingUnreadMark } from "./optimisticUnread.ts";

/**
 * The rules of unread marks, as pure functions over {@link UnreadState}.
 * `Unread.ts` holds the state, runs these, and makes the calls they ask
 * for. Everything here is kept in memory only: the server holds the read
 * positions, and the first `channel-sequences` answer after a start brings
 * them back, so the local cache keeps none.
 *
 * Per account and workspace, per channel the person is in (a conversation
 * too), the state holds ({@link ChannelReadState}) the person's read
 * position as shown here, the position the server is known to hold, how
 * many messages past it are unread, and how far that count goes
 * (`countedThrough`, the latest sequence it covers). Two sources feed it:
 *
 * - a `channel-sequences` answer, which the catch-up after every live
 *   open and passed check fetches anyway. It is the server's own count
 *   (`unreadCountOf` in `@zeke/db`), so it replaces what was counted here,
 *   except where this app already knows a later sequence, or has a mark
 *   of its own at the same sequence still waiting for the server's answer
 *   ({@link withSequencesAnswer}): an answer can be older than either. A
 *   channel the answer gives no read state for (a server from before read
 *   positions) has none here.
 * - the live notices. A `ChannelMessage` past what was counted adds one
 *   when it is in the main list and someone else wrote it
 *   ({@link withChannelMessage}). What cannot be counted exactly here asks
 *   for the workspace's answer again (`needsReload`): a notice that skips
 *   sequences, one that does not say who wrote it (a history line's, a
 *   retry's), and a read position (another computer's `ChannelRead`, or
 *   the server's answer to a mark) that leaves part of a count uncovered.
 *
 * A channel the state does not know (a public channel only viewed, a
 * channel joined since the last answer, a conversation that just reached
 * the person) gets no count from a notice. A notice that would count in
 * one asks for the answer again, which lists it if the person is in it;
 * a channel only viewed is never listed, so it never has read state and
 * is never marked read. The channel on screen never asks: a public
 * channel only viewed hears every message while it is on screen, and
 * asking for each would cost a request per message. One joined since the
 * last answer is counted from the next answer, which the live check or
 * the next notice after it leaves the screen brings.
 *
 * Marking read happens only for the channel on screen, while its page is
 * what the window shows and the window has focus ({@link settleVisit}). It
 * is shown at once: the position moves to what was counted and the count
 * to 0, the count kept aside (`hiddenUnread`) until the server answers. A
 * mark the server confirms is done; a mark that fails is undone
 * ({@link withMarkFailed}): the count comes back and the channel waits for
 * the next trigger (an answer, the window's focus, the page shown again,
 * a notice for the channel, opening it again) before it is posted again,
 * so a server that keeps refusing never makes a loop.
 *
 * It is also marked when nothing is unread but its read position trails
 * what was counted by {@link markTrailingAfter}: the server's count walks
 * every row past the position, the person's own included (see
 * `readPositions.ts` in `@zeke/db`), so a position that never moves (the
 * notes space, where nothing ever counts) would make every catch-up walk
 * the channel's whole history.
 *
 * Mentions are counted beside the unread messages, the same way
 * (`mentionCount`): the server's count in each answer (its
 * `message_mentions` rows past the read position, a plain reply's
 * included), and one more for a `ChannelMessage` past what was counted
 * whose `mentions` name this account's person or say `channel`, written by
 * someone else. A notice whose `mentions` say `here` cannot be counted
 * here (the app cannot know whether its person was online when it was
 * sent), so it asks for the answer again. Marking read clears the mention
 * count with the unread count, and the channel on screen is marked when
 * either is above 0: a mention in a plain reply leaves the channel read
 * but counts.
 *
 * Beside its read state each channel keeps the person's own notification
 * setting for it (`notify`): from each answer (a server from before channel
 * settings sends none, which is `usual`), and from a `ChannelNotifyChanged`
 * notice (the person changed it on another computer, or this one). A
 * change made here shows at once (`pendingNotify`) until the server
 * answers: the answer replaces it ({@link withNotifySaved}), a refusal
 * puts the server's back ({@link withNotifyFailed}). A muted channel
 * (`nothing`) is counted as any other; what it changes is the window's and
 * the notifications' to decide, from the view's `notifySettings`.
 *
 * The "NEW" line belongs to one visit of a channel ({@link Visit}): the
 * time it stays on screen. It is decided once per arrival, when the
 * channel comes on screen, its page is shown again, or the window gets
 * focus back, at the first moment it can be marked and its read state is
 * known; it marks the read position from before that mark. Messages that
 * arrive while the person watches are read at once and draw no line; the
 * line stays where it is until another channel comes on screen.
 *
 * Marking a message unread ({@link withMarkedUnread}) is the one move back:
 * the server answers the position it stored (just before the message) and
 * its own counts from it, which replace what was held, and the room tells
 * the person's other computers the same (`ChannelUnread`). On the channel
 * on screen it also holds the visit unread (`holdUnread`): the "NEW" line
 * moves to just above the message, and nothing marks the channel read,
 * not the window's focus nor new messages, until the visit ends (another
 * channel comes on screen) or the person sends a message there. Otherwise
 * marking unread the channel being looked at would be undone at once.
 *
 * A mark made here reaches this app twice, the server's answer and the
 * room's echo (`ChannelUnread` goes to every connection of the person),
 * in either order. Both carry the `markId` this app made for it, so the
 * first is taken and the second dropped (`ownUnreadMarks.ts`): it cannot
 * move back a channel read in between. A mark made here holds the visit
 * from the moment it is made, so its answer or echo never starts a hold:
 * a hold ended meanwhile (a message sent, the channel left and opened
 * again) stays ended. Only a mark from another computer starts one.
 */

/**
 * How far a read position may trail what was counted, with nothing unread,
 * before the channel on screen is marked anyway: past it the server's
 * count reads that many rows that cannot count (see the top of this file).
 * 50 keeps each count's walk short, and costs one mark per 50 of the
 * person's own messages.
 */
export const markTrailingAfter = 50;

/** One channel's read state. */
export interface ChannelReadState {
  /** The read position as shown here, a mark waiting for the server's answer included. */
  readonly lastReadSequence: number;
  /** The read position the server is known to hold. */
  readonly confirmedReadSequence: number;
  /** Unread messages past `lastReadSequence`, at most `unreadCountCap`. */
  readonly unreadCount: number;
  /** The latest sequence the count covers: a notice at or below it is counted already. */
  readonly countedThrough: number;
  /** Unread messages a mark not yet confirmed took out of the count, given back if it fails. */
  readonly hiddenUnread: number;
  /** Unread mentions of the person past `lastReadSequence`, at most `unreadCountCap`. */
  readonly mentionCount: number;
  /** Mentions a mark not yet confirmed took out of the count, given back if it fails. */
  readonly hiddenMentions: number;
  /** A mark failed: none is posted again until the next trigger (see the top of this file). */
  readonly markBlocked: boolean;
  /** The person's own notification setting for the channel, as the server is known to hold it. */
  readonly notify: ChannelNotify;
  /** A setting chosen here and not yet answered by the server; it shows in place of `notify`. */
  readonly pendingNotify: ChannelNotify | undefined;
  /**
   * The order number ({@link startSequencesRead}'s counter) of the last
   * time the channel was marked unread, 0 for never: an answer whose
   * request started before it may hold the older, forward position.
   */
  readonly unreadMarkedAt: number;
  /** An optimistic "Mark unread" in flight for this channel, if any. */
  readonly pendingUnreadMark: PendingUnreadMark | undefined;
}

/** The read state of one workspace through one account. */
export interface WorkspaceReadState {
  readonly accountId: string;
  readonly workspaceId: string;
  /** By channel id. */
  readonly channels: ReadonlyMap<string, ChannelReadState>;
}

/** One stay of a channel on screen: see the top of this file. */
export interface Visit {
  readonly key: ChannelKey;
  /** Whether the next settle that can mark, with known read state, decides the line. */
  readonly lineMayStart: boolean;
  /** The read position the "NEW" line follows, or `null` for no line. */
  readonly newAfterSequence: number | null;
  /**
   * The person marked the channel unread during this visit: nothing marks
   * it read until the visit ends or they send a message there (see the top
   * of this file).
   */
  readonly holdUnread: boolean;
}

export interface UnreadState {
  /** By {@link workspaceKey}. */
  readonly workspaces: ReadonlyMap<string, WorkspaceReadState>;
  /** The channel on screen, or `undefined` when none is. */
  readonly visit: Visit | undefined;
  /** Whether one of the app's windows has focus, as Electron says. */
  readonly focused: boolean;
  /**
   * What the window shows, as the window says (`ShownPage`): the channel's
   * page, its open thread on its own (Home's Threads view: the thread is
   * looked at, the channel's page is not), or another page (Members, say).
   */
  readonly shownPage: ShownPage;
  /**
   * The last number given to a `channel-sequences` request as it started,
   * to a confirmed change of a channel's setting, or to a channel marked
   * unread: one counter, so they can be ordered ({@link startSequencesRead}).
   */
  readonly lastOrder: number;
  /**
   * By {@link workspaceKey}: the number of the latest confirmed change of
   * one of the workspace's channel settings ({@link withNotifyConfirmed}).
   */
  readonly notifyConfirmedAt: ReadonlyMap<string, number>;
}

export const emptyUnread: UnreadState = {
  workspaces: new Map(),
  visit: undefined,
  focused: false,
  shownPage: "other",
  lastOrder: 0,
  notifyConfirmedAt: new Map(),
};

/**
 * A `channel-sequences` request is about to start, from `Unread`'s own
 * reload or `Live`'s catch-up: answers its number, which goes with its
 * answer to {@link withSequencesAnswer}.
 */
export const startSequencesRead = (state: UnreadState): readonly [number, UnreadState] => {
  const order = state.lastOrder + 1;
  return [order, { ...state, lastOrder: order }];
};

/**
 * A change of a channel's setting in the workspace was confirmed (the
 * server's answer to a save from here, or the room's notice of one): an
 * answer whose request started before now may have read the older
 * setting, so {@link withSequencesAnswer} takes no setting from it.
 */
export const withNotifyConfirmed = (
  state: UnreadState,
  accountId: string,
  workspaceId: string,
): UnreadState => {
  const order = state.lastOrder + 1;
  return {
    ...state,
    lastOrder: order,
    notifyConfirmedAt: new Map(state.notifyConfirmedAt).set(
      workspaceKey(accountId, workspaceId),
      order,
    ),
  };
};

/** The key of one workspace through one account; no two pairs of ids share one. */
export const workspaceKey = (accountId: string, workspaceId: string) =>
  JSON.stringify([accountId, workspaceId]);

const keyOfChannel = (key: ChannelKey) => workspaceKey(key.accountId, key.workspaceId);

/** The read state of channel `key`, if the state knows it. */
export const readStateOf = (state: UnreadState, key: ChannelKey) =>
  state.workspaces.get(keyOfChannel(key))?.channels.get(key.channelId);

/** `state` with channel `key`'s read state replaced by `next`. */
export const withChannel = (
  state: UnreadState,
  key: ChannelKey,
  next: ChannelReadState,
): UnreadState => {
  const workspace = state.workspaces.get(keyOfChannel(key));
  if (workspace === undefined) {
    return state;
  }
  return {
    ...state,
    workspaces: new Map(state.workspaces).set(keyOfChannel(key), {
      ...workspace,
      channels: new Map(workspace.channels).set(key.channelId, next),
    }),
  };
};

/** `state` with `update` applied to channel `key`'s read state, if it knows it. */
const updateChannel = (
  state: UnreadState,
  key: ChannelKey,
  update: (channel: ChannelReadState) => ChannelReadState,
): UnreadState => {
  const channel = readStateOf(state, key);
  return channel === undefined ? state : withChannel(state, key, update(channel));
};

/** A new state, and whether to ask the server for the workspace's answer again. */
export interface WithReload {
  readonly state: UnreadState;
  readonly needsReload: boolean;
}

/**
 * `channel` with the server known to hold `position`: the shown position
 * moves up to it, a count it covers entirely becomes 0, and a mark it
 * confirms gives up what it kept aside. `needsReload` says a newer
 * position stops short of what was counted while some of it is counted
 * unread, or as mentions: how many of those it read only the server can say (a mark
 * posted before more messages were counted, a read on another computer).
 */
const confirmRead = (
  channel: ChannelReadState,
  position: number,
): { readonly channel: ChannelReadState; readonly needsReload: boolean } => {
  const confirmedReadSequence = Math.max(channel.confirmedReadSequence, position);
  if (channel.pendingUnreadMark !== undefined) {
    return {
      channel: { ...channel, confirmedReadSequence },
      needsReload: false,
    };
  }
  const lastReadSequence = Math.max(channel.lastReadSequence, position);
  if (position >= channel.countedThrough) {
    return {
      channel: {
        ...channel,
        confirmedReadSequence,
        lastReadSequence,
        unreadCount: 0,
        hiddenUnread: 0,
        mentionCount: 0,
        hiddenMentions: 0,
      },
      needsReload: false,
    };
  }
  const markConfirmed = confirmedReadSequence >= lastReadSequence;
  return {
    channel: {
      ...channel,
      confirmedReadSequence,
      lastReadSequence,
      hiddenUnread: markConfirmed ? 0 : channel.hiddenUnread,
      hiddenMentions: markConfirmed ? 0 : channel.hiddenMentions,
    },
    needsReload:
      position > channel.confirmedReadSequence &&
      (channel.unreadCount > 0 || channel.mentionCount > 0),
  };
};

/**
 * Takes a `channel-sequences` answer for a workspace. It lists every
 * channel the person is in there, so a channel it leaves out is dropped,
 * and so is one it gives no read state for. For each other channel, the
 * answer replaces what is held, unless the held state knows a later
 * sequence than the answer's latest (a notice counted after the answer was
 * read), or the same sequence with a mark of its own still waiting for the
 * server (a mark made after it was read). Then the held count stays, with
 * the answer's read position taken as the server's. An answer whose
 * request started before the channel was last marked unread
 * (`unreadMarkedAt`) leaves it as held. An answer is a trigger: a channel
 * whose mark failed may be marked again.
 *
 * Channel settings are not ordered by sequences but by when the request
 * started (`startedAt`, from {@link startSequencesRead}): an answer whose
 * request started after the workspace's latest confirmed change
 * ({@link withNotifyConfirmed}) brings each channel's setting; one that
 * started before it may have read an older setting, so a channel already
 * held keeps its own. A change of this computer's still out keeps showing
 * either way.
 */
export const withSequencesAnswer = (
  state: UnreadState,
  accountId: string,
  workspaceId: string,
  channels: ReadonlyArray<ChannelSequence>,
  startedAt: number,
): UnreadState => {
  const key = workspaceKey(accountId, workspaceId);
  const held = state.workspaces.get(key)?.channels;
  const settingsAreNewer = startedAt > (state.notifyConfirmedAt.get(key) ?? 0);
  const next = new Map<string, ChannelReadState>();
  for (const answer of channels) {
    if (answer.lastReadSequence === undefined || answer.unreadCount === undefined) {
      continue;
    }
    const known = held?.get(answer.channelId);
    const markWaiting = known !== undefined && known.lastReadSequence > known.confirmedReadSequence;
    const notify =
      settingsAreNewer || known === undefined
        ? (answer.notifySetting ?? defaultChannelNotify)
        : known.notify;
    if (known !== undefined && known.pendingUnreadMark !== undefined) {
      // An optimistic mark-unread is still in flight: keep its preview intact,
      // while recording server progress so rollback knows whether to reload.
      next.set(answer.channelId, {
        ...known,
        confirmedReadSequence: Math.max(known.confirmedReadSequence, answer.lastReadSequence),
        countedThrough: Math.max(known.countedThrough, answer.latestSequence),
        markBlocked: false,
        notify,
      });
      continue;
    }
    if (known !== undefined && startedAt <= known.unreadMarkedAt) {
      // Read before the channel was marked unread: its position may be the
      // forward one the mark moved back from. What is held stays.
      next.set(answer.channelId, { ...known, markBlocked: false, notify });
      continue;
    }
    const answerIsOlder =
      known !== undefined &&
      (known.countedThrough > answer.latestSequence ||
        (known.countedThrough === answer.latestSequence &&
          markWaiting &&
          known.lastReadSequence > answer.lastReadSequence));
    next.set(
      answer.channelId,
      answerIsOlder
        ? {
            ...confirmRead(known, answer.lastReadSequence).channel,
            markBlocked: false,
            // Ordered by when its request started, not by sequences.
            notify,
          }
        : {
            notify,
            pendingNotify: known?.pendingNotify,
            lastReadSequence: answer.lastReadSequence,
            confirmedReadSequence: answer.lastReadSequence,
            unreadCount: answer.unreadCount,
            countedThrough: answer.latestSequence,
            hiddenUnread: 0,
            // A server from before mentions sends no count: none here.
            mentionCount: answer.mentionCount ?? 0,
            hiddenMentions: 0,
            markBlocked: false,
            unreadMarkedAt: known?.unreadMarkedAt ?? 0,
            pendingUnreadMark: undefined,
          },
    );
  }
  return {
    ...state,
    workspaces: new Map(state.workspaces).set(key, { accountId, workspaceId, channels: next }),
  };
};

/** What a live `ChannelMessage` says, as {@link withChannelMessage} reads it. */
export interface ChannelMessageNotice {
  readonly sequence: number;
  /** `undefined` when the notice does not say (a history line, a retry, an older server). */
  readonly authorUserId?: string | null;
  readonly inMainList?: boolean;
  /** Who the message counts as a mention for; `undefined` when nobody. */
  readonly mentions?: {
    readonly userIds: ReadonlyArray<string>;
    readonly channel: boolean;
    readonly here: boolean;
  };
}

/**
 * Takes a `ChannelMessage` notice for channel `key`; `ownUserId` is the
 * account's person (an account id is their user id). A notice at or below
 * what was counted changes nothing, so a duplicate or a late one never
 * counts twice. One past it that says who wrote it moves the count on to
 * its sequence, adding one when it is in the main list and someone else
 * wrote it (a deleted author, `null`, counts as someone else). One past it
 * that does not say is unknown: it moves nothing, so the notice that does
 * say is still counted, and asks for the answer again. A notice that skips
 * sequences means notices were lost or are arriving out of order: what it
 * skipped cannot be counted here, so it asks too. So does a notice that
 * would count in a channel the state does not know, unless that channel is
 * on screen (see the top of this file). A notice for a known channel is a
 * trigger: a channel whose mark failed may be marked again.
 *
 * Its `mentions` count one more mention when they name `ownUserId` or say
 * `channel` and someone else wrote it; `here` alone cannot be counted here
 * and asks for the answer again, like anything else it cannot count.
 */
export const withChannelMessage = (
  state: UnreadState,
  key: ChannelKey,
  notice: ChannelMessageNotice,
  ownUserId: string,
): WithReload => {
  const sent = withOwnMessageSent(state, key, notice, ownUserId);
  return countChannelMessage(sent, key, notice, ownUserId);
};

/**
 * The person's own new message in the main list of the channel on screen
 * ends a hold of the visit (`holdUnread`): sending there reads it, as in
 * any chat. A reply only in a thread does not, nor a notice that does not
 * say where it is, nor a late notice of one the count already covers (sent
 * before the mark).
 */
const withOwnMessageSent = (
  state: UnreadState,
  key: ChannelKey,
  notice: ChannelMessageNotice,
  ownUserId: string,
): UnreadState =>
  notice.authorUserId === ownUserId &&
  notice.inMainList === true &&
  notice.sequence > (readStateOf(state, key)?.countedThrough ?? 0)
    ? updateChannel(withUnreadHold(state, key, false), key, (channel) =>
        channel.pendingUnreadMark === undefined
          ? channel
          : { ...channel, pendingUnreadMark: undefined },
      )
    : state;

const countChannelMessage = (
  state: UnreadState,
  key: ChannelKey,
  notice: ChannelMessageNotice,
  ownUserId: string,
): WithReload => {
  const channel = readStateOf(state, key);
  const says = notice.authorUserId !== undefined && notice.inMainList !== undefined;
  const byOther = says && notice.authorUserId !== ownUserId;
  const counts = byOther && (notice.inMainList ?? false);
  const { mentions } = notice;
  const mentionsOwn =
    byOther && mentions !== undefined && (mentions.channel || mentions.userIds.includes(ownUserId));
  const maybeMentionsOwn = byOther && mentions !== undefined && mentions.here && !mentionsOwn;
  if (channel === undefined) {
    const onScreen = state.visit !== undefined && isSameChannel(state.visit.key, key);
    return {
      state,
      needsReload:
        (counts || mentionsOwn || maybeMentionsOwn) &&
        !onScreen &&
        state.workspaces.has(keyOfChannel(key)),
    };
  }
  if (notice.sequence <= channel.countedThrough) {
    return { state, needsReload: false };
  }
  const unblocked = { ...channel, markBlocked: false };
  if (!says) {
    return { state: withChannel(state, key, unblocked), needsReload: true };
  }
  return {
    state: withChannel(state, key, {
      ...unblocked,
      unreadCount: counts ? Math.min(channel.unreadCount + 1, unreadCountCap) : channel.unreadCount,
      mentionCount: mentionsOwn
        ? Math.min(channel.mentionCount + 1, unreadCountCap)
        : channel.mentionCount,
      countedThrough: notice.sequence,
    }),
    needsReload: notice.sequence > channel.countedThrough + 1 || maybeMentionsOwn,
  };
};

/**
 * Whether a `MessagesChanged` notice may have changed the unread or
 * mention count of the person `ownUserId` in channel `key`: the change
 * added a mention that may be theirs (their id, `channel` or `here`), took
 * one away from someone, or deleted a message the counts may have counted
 * (`countsChanged`: one in the main list, or a mention). Only the server
 * can count it again (a new mention of a message already read past counts
 * in none, and a delete says nothing of whose counts it touched), so the
 * workspace's answer is asked again, coalesced; nothing is added or taken
 * here. Only the room's notice asks: the answer to the person's own delete
 * asks nothing, so a delete costs one answer whichever of the two comes
 * first (the room tells every connection of the deleter too).
 *
 * A delete that names its message's sequence (`deletedSequence`) asks only
 * when it is past the read position the server holds: both counts count
 * only past it (the unread messages and the `message_mentions` rows), so a
 * message read past was in neither, muted or not. A pending mark does not
 * count, since a failed one gives its counts back. A channel with no read
 * state asks as a new message of it would (`withChannelMessage`): only
 * when its workspace is known and it is not the channel on screen, which
 * then is only viewed and counts nothing. So in a busy channel only the
 * apps that had not read the message yet ask.
 */
export const changeTouchesCounts = (
  state: UnreadState,
  key: ChannelKey,
  notice: LiveMessagesChanged,
  ownUserId: string,
): boolean => {
  if (
    notice.mentions !== undefined &&
    (notice.mentions.userIds.includes(ownUserId) || notice.mentions.channel || notice.mentions.here)
  ) {
    return true;
  }
  if (notice.countsChanged === true && notice.deletedSequence !== undefined) {
    const channel = readStateOf(state, key);
    if (channel !== undefined) {
      return notice.deletedSequence > channel.confirmedReadSequence;
    }
    const onScreen = state.visit !== undefined && isSameChannel(state.visit.key, key);
    return state.workspaces.has(keyOfChannel(key)) && !onScreen;
  }
  return notice.countsChanged === true || notice.mentionsRemoved === true;
};

/**
 * Takes a read position the server holds for channel `key`: a
 * `ChannelRead` notice (the person read it on another computer, or this
 * one: the room tells all of their connections), or the server's answer to
 * a mark posted from here. It only ever moves forward, so an older one
 * changes nothing; see `confirmRead` for when it asks again.
 */
export const withReadPosition = (
  state: UnreadState,
  key: ChannelKey,
  lastReadSequence: number,
): WithReload => {
  const channel = readStateOf(state, key);
  if (channel === undefined) {
    return { state, needsReload: false };
  }
  const confirmed = confirmRead(channel, lastReadSequence);
  return { state: withChannel(state, key, confirmed.channel), needsReload: confirmed.needsReload };
};

/**
 * A mark of channel `key` could not be posted, or the server refused it:
 * it is undone. The shown position goes back to the server's, the count it
 * kept aside comes back, and no mark is posted again until the next
 * trigger (see the top of this file).
 */
export const withMarkFailed = (state: UnreadState, key: ChannelKey): UnreadState =>
  updateChannel(state, key, (channel) => {
    if (channel.pendingUnreadMark !== undefined) {
      const { previous } = channel.pendingUnreadMark;
      return {
        ...channel,
        pendingUnreadMark: {
          ...channel.pendingUnreadMark,
          previous: {
            ...previous,
            lastReadSequence: channel.confirmedReadSequence,
            unreadCount: Math.min(previous.unreadCount + previous.hiddenUnread, unreadCountCap),
            hiddenUnread: 0,
            mentionCount: Math.min(previous.mentionCount + previous.hiddenMentions, unreadCountCap),
            hiddenMentions: 0,
          },
        },
      };
    }
    return {
      ...channel,
      lastReadSequence: channel.confirmedReadSequence,
      unreadCount: Math.min(channel.unreadCount + channel.hiddenUnread, unreadCountCap),
      hiddenUnread: 0,
      mentionCount: Math.min(channel.mentionCount + channel.hiddenMentions, unreadCountCap),
      hiddenMentions: 0,
      markBlocked: true,
    };
  });

/**
 * What the server stored when the channel was marked unread, and its
 * counts from it through `latestSequence` (`channelUnreadPositionFields`).
 */
export type UnreadPosition = Omit<ChannelUnreadPosition, "_tag" | "channelId" | "markId">;

/**
 * Takes a mark unread of channel `key`: the position moves back (or on) to
 * the one the server stored, and the server's counts replace what was
 * held, with nothing kept aside for a mark. A count that covers less than
 * what was counted here (a message heard since the server counted) asks
 * for the answer again. The mark takes an order number (`unreadMarkedAt`),
 * so an answer read before it cannot put the older position back. When
 * the channel is on screen and `startsHold` (a mark from another
 * computer), or its visit is held already (a mark from here whose hold is
 * still on), the visit is held unread with its "NEW" line just above the
 * message (see the top of this file): otherwise the one looking at it
 * would mark it read at once. A channel the state does not know changes
 * nothing.
 */
export const withMarkedUnread = (
  state: UnreadState,
  key: ChannelKey,
  position: UnreadPosition,
  startsHold: boolean,
  markId?: string,
): WithReload => {
  const channel = readStateOf(state, key);
  if (channel === undefined) {
    return { state, needsReload: false };
  }
  // A newer own optimistic mark-unread superseded this own response; let the
  // newer mark stay shown while recording that the server moved to `position`.
  // Never drop an external mark-unread from another computer (`startsHold`).
  if (
    !startsHold &&
    channel.pendingUnreadMark !== undefined &&
    markId !== undefined &&
    channel.pendingUnreadMark.markId !== markId
  ) {
    const order = state.lastOrder + 1;
    return {
      state: withChannel({ ...state, lastOrder: order }, key, {
        ...channel,
        confirmedReadSequence: position.lastReadSequence,
        countedThrough: Math.max(channel.countedThrough, position.latestSequence),
        unreadMarkedAt: order,
        pendingUnreadMark: {
          ...channel.pendingUnreadMark,
          confirmedSuperseded: true,
        },
      }),
      needsReload: false,
    };
  }
  const order = state.lastOrder + 1;
  const next = withChannel({ ...state, lastOrder: order }, key, {
    ...channel,
    lastReadSequence: position.lastReadSequence,
    confirmedReadSequence: position.lastReadSequence,
    unreadCount: position.unreadCount,
    mentionCount: position.mentionCount,
    countedThrough: Math.max(channel.countedThrough, position.latestSequence),
    hiddenUnread: 0,
    hiddenMentions: 0,
    markBlocked: false,
    unreadMarkedAt: order,
    pendingUnreadMark: undefined,
  });
  const visit = next.visit;
  const holds =
    visit !== undefined && isSameChannel(visit.key, key) && (startsHold || visit.holdUnread);
  return {
    state: holds
      ? {
          ...next,
          visit: {
            ...visit,
            lineMayStart: false,
            newAfterSequence: position.lastReadSequence,
            holdUnread: true,
          },
        }
      : next,
    needsReload: channel.countedThrough > position.latestSequence,
  };
};

/**
 * Holds the visit of channel `key` unread, or ends the hold, when it is
 * the channel on screen: held as the person marks it unread here, before
 * the server answers, so nothing marks it read meanwhile; ended when that
 * mark could not be made.
 */
export const withUnreadHold = (state: UnreadState, key: ChannelKey, hold: boolean): UnreadState =>
  state.visit !== undefined &&
  isSameChannel(state.visit.key, key) &&
  state.visit.holdUnread !== hold
    ? { ...state, visit: { ...state.visit, holdUnread: hold } }
    : state;

/**
 * Keeps the read state of the workspaces `keep` names ({@link workspaceKey})
 * only: those of the rail, through accounts that are signed in. A
 * workspace the rail drops takes its read state with it.
 */
export const onlyWorkspaces = (state: UnreadState, keep: ReadonlySet<string>): UnreadState => {
  const kept = [...state.workspaces].filter(([key]) => keep.has(key));
  return kept.length === state.workspaces.size
    ? state
    : {
        ...state,
        workspaces: new Map(kept),
        notifyConfirmedAt: new Map([...state.notifyConfirmedAt].filter(([key]) => keep.has(key))),
      };
};

/**
 * Drops the read state of `channelIds` in one workspace: the person left
 * them, hid them, or they are gone, as the channel list on screen says, so
 * the sidebar and the rail stop counting them at once. One that comes back
 * (a hidden conversation's next message) asks for the answer again, which
 * lists it.
 */
export const withoutChannels = (
  state: UnreadState,
  accountId: string,
  workspaceId: string,
  channelIds: ReadonlyArray<string>,
): UnreadState => {
  const key = workspaceKey(accountId, workspaceId);
  const workspace = state.workspaces.get(key);
  if (workspace === undefined || !channelIds.some((id) => workspace.channels.has(id))) {
    return state;
  }
  const channels = new Map(workspace.channels);
  for (const channelId of channelIds) {
    channels.delete(channelId);
  }
  return { ...state, workspaces: new Map(state.workspaces).set(key, { ...workspace, channels }) };
};

/**
 * What is known of the person's own notification setting for channel
 * `key`: nothing yet for a workspace no answer has come for (the app has
 * just started, or the workspace just reached the rail), `not-in-channel`
 * for a channel the answer does not list (a public channel only viewed, one
 * joined or a conversation that reached the person since), else the
 * setting as shown, a change not yet answered included.
 */
export type HeldNotify =
  | { readonly kind: "workspace-not-known" }
  | { readonly kind: "not-in-channel" }
  | { readonly kind: "held"; readonly setting: ChannelNotify };

export const heldNotifyOf = (state: UnreadState, key: ChannelKey): HeldNotify => {
  if (!state.workspaces.has(keyOfChannel(key))) {
    return { kind: "workspace-not-known" };
  }
  const channel = readStateOf(state, key);
  return channel === undefined
    ? { kind: "not-in-channel" }
    : { kind: "held", setting: channel.pendingNotify ?? channel.notify };
};

/**
 * Whether the server is known to hold `setting` for channel `key`, with
 * no change of this computer's waiting for its answer: a notice saying so
 * changes nothing (`Unread.channelNotifyChanged` then asks no answer).
 */
export const isNotifySettled = (state: UnreadState, key: ChannelKey, setting: ChannelNotify) => {
  const channel = readStateOf(state, key);
  return channel !== undefined && channel.notify === setting && channel.pendingNotify === undefined;
};

/**
 * Takes a `ChannelNotifyChanged` notice: the server now holds `setting` for
 * channel `key`. A change made here that it matches is done.
 */
export const withChannelNotify = (
  state: UnreadState,
  key: ChannelKey,
  setting: ChannelNotify,
): UnreadState =>
  updateChannel(state, key, (channel) => ({
    ...channel,
    notify: setting,
    pendingNotify: channel.pendingNotify === setting ? undefined : channel.pendingNotify,
  }));

/** The person chose `setting` for channel `key` here: it shows at once, until the server answers. */
export const withNotifyPending = (
  state: UnreadState,
  key: ChannelKey,
  setting: ChannelNotify,
): UnreadState => updateChannel(state, key, (channel) => ({ ...channel, pendingNotify: setting }));

/**
 * The server saved `stored` for channel `key`, answering the change to
 * `sent` made here. A newer change made meanwhile still shows.
 */
export const withNotifySaved = (
  state: UnreadState,
  key: ChannelKey,
  sent: ChannelNotify,
  stored: ChannelNotify,
): UnreadState =>
  updateChannel(state, key, (channel) => ({
    ...channel,
    notify: stored,
    pendingNotify: channel.pendingNotify === sent ? undefined : channel.pendingNotify,
  }));

/**
 * The change to `sent` for channel `key` could not be saved: the server's
 * setting shows again, unless a newer change was made meanwhile.
 */
export const withNotifyFailed = (
  state: UnreadState,
  key: ChannelKey,
  sent: ChannelNotify,
): UnreadState =>
  updateChannel(state, key, (channel) =>
    channel.pendingNotify === sent ? { ...channel, pendingNotify: undefined } : channel,
  );

/** `visit` after an arrival: its line may be decided, and its channel's failed mark tried again. */
const arrived = (state: UnreadState, visit: Visit): UnreadState =>
  updateChannel({ ...state, visit: { ...visit, lineMayStart: true } }, visit.key, (channel) =>
    channel.markBlocked ? { ...channel, markBlocked: false } : channel,
  );

/**
 * Follows the channel on screen: another channel (or none) ends the visit,
 * and with it the "NEW" line, and starts a new one, an arrival. The same
 * channel changes nothing.
 */
export const withChannelOnScreen = (
  state: UnreadState,
  onScreen: ChannelKey | undefined,
): UnreadState => {
  if (onScreen === undefined) {
    return state.visit === undefined ? state : { ...state, visit: undefined };
  }
  if (state.visit !== undefined && isSameChannel(state.visit.key, onScreen)) {
    return state;
  }
  return arrived(state, {
    key: {
      accountId: onScreen.accountId,
      workspaceId: onScreen.workspaceId,
      channelId: onScreen.channelId,
    },
    lineMayStart: true,
    newAfterSequence: null,
    holdUnread: false,
  });
};

/**
 * Follows the window's focus. Getting it back is an arrival like opening
 * the channel: the next settle may draw a "NEW" line, if there is none yet.
 */
export const withFocus = (state: UnreadState, focused: boolean): UnreadState => {
  if (focused === state.focused) {
    return state;
  }
  const next = { ...state, focused };
  return focused && next.visit !== undefined ? arrived(next, next.visit) : next;
};

/**
 * Follows what the window shows (`ShownPage`). Coming back to the
 * channel's page (from Members, say, or its thread alone) is an arrival
 * too.
 */
export const withShownPage = (state: UnreadState, shownPage: ShownPage): UnreadState => {
  if (shownPage === state.shownPage) {
    return state;
  }
  const next = { ...state, shownPage };
  return shownPage === "channel" && next.visit !== undefined ? arrived(next, next.visit) : next;
};

/**
 * The channel the person is looking at: the one on screen, while its page
 * is what the window shows and the window has focus. Only it is marked
 * read ({@link settleVisit}), and no notification is shown for a message
 * in it (`notificationRules.ts`): the person sees it arrive.
 */
export const watchedChannel = (state: UnreadState): ChannelKey | undefined =>
  state.visit !== undefined && state.focused && state.shownPage === "channel"
    ? state.visit.key
    : undefined;

/**
 * The channel whose open thread the person is looking at: the one on
 * screen, while its page or its thread alone is what the window shows and
 * the window has focus. `Messages` marks the open thread seen by it, never
 * the channel read.
 */
export const watchedThreadChannel = (state: UnreadState): ChannelKey | undefined =>
  state.visit !== undefined && state.focused && state.shownPage !== "other"
    ? state.visit.key
    : undefined;

/** A read position to post: channel `key` read up to `sequence`. */
export interface MarkRead {
  readonly key: ChannelKey;
  readonly sequence: number;
}

/**
 * What to do for the channel on screen now. Nothing while its page is not
 * shown, the window has no focus, its read state is not known, its last
 * mark failed and no trigger came since, or the person marked it unread
 * during this visit (`holdUnread`). Otherwise, at the first settle
 * after an arrival, the "NEW" line is decided (see the top of this file);
 * then, if anything is unread, a mention included, or the read position
 * trails what was counted by {@link markTrailingAfter}, it is marked read
 * here at once and `mark` says what to post.
 */
export const settleVisit = (
  state: UnreadState,
): { readonly state: UnreadState; readonly mark: MarkRead | undefined } => {
  const { visit } = state;
  if (visit === undefined || watchedChannel(state) === undefined) {
    return { state, mark: undefined };
  }
  const channel = readStateOf(state, visit.key);
  if (channel === undefined || channel.markBlocked || visit.holdUnread) {
    return { state, mark: undefined };
  }
  let next = state;
  if (visit.lineMayStart) {
    next = {
      ...next,
      visit: {
        ...visit,
        lineMayStart: false,
        newAfterSequence:
          visit.newAfterSequence === null && channel.unreadCount > 0
            ? channel.lastReadSequence
            : visit.newAfterSequence,
      },
    };
  }
  const trails = channel.countedThrough - channel.lastReadSequence >= markTrailingAfter;
  if (channel.unreadCount === 0 && channel.mentionCount === 0 && !trails) {
    return { state: next, mark: undefined };
  }
  return {
    state: withChannel(next, visit.key, {
      ...channel,
      lastReadSequence: Math.max(channel.lastReadSequence, channel.countedThrough),
      unreadCount: 0,
      hiddenUnread: Math.min(channel.hiddenUnread + channel.unreadCount, unreadCountCap),
      mentionCount: 0,
      hiddenMentions: Math.min(channel.hiddenMentions + channel.mentionCount, unreadCountCap),
      pendingUnreadMark: undefined,
    }),
    mark: { key: visit.key, sequence: channel.countedThrough },
  };
};

/** The view the window gets. */
export const unreadForView = (state: UnreadState): UnreadView => ({
  _tag: "UnreadView",
  workspaces: [...state.workspaces.values()].map(({ accountId, workspaceId, channels }) => ({
    accountId,
    workspaceId,
    channels: [...channels]
      .filter(([, channel]) => channel.unreadCount > 0 || channel.mentionCount > 0)
      .map(([channelId, channel]) => ({
        channelId,
        unreadCount: channel.unreadCount,
        mentionCount: channel.mentionCount,
      })),
    notifySettings: [...channels]
      .map(([channelId, channel]) => ({
        channelId,
        setting: channel.pendingNotify ?? channel.notify,
      }))
      .filter((entry) => entry.setting !== defaultChannelNotify),
  })),
  newLine:
    state.visit === undefined || state.visit.newAfterSequence === null
      ? null
      : { ...state.visit.key, afterSequence: state.visit.newAfterSequence },
});
