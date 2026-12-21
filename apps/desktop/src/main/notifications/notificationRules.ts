import type {
  ChannelView,
  LiveMentionNotice,
  MessageMentions,
  MessageReaction,
  UnreadView,
} from "@zeke/shared";
import {
  effectiveRule,
  type NotificationContent,
  type NotifyPlace,
  type NotifyRule,
  reactionNotificationContent,
  shouldNotifyForMessage,
  shouldNotifyForReaction,
  takesWithoutMention,
} from "@zeke/shared/notificationRules";
import { isMutedSetting } from "@zeke/shared/notifySettings";
import { badgeCountOfChannel, unreadCountLabel } from "@zeke/shared/unreadCounts";
import { type ChannelKey, channelKeyText } from "../channelKey.ts";

/**
 * The rules of desktop notifications and of the Dock's badge, as pure
 * functions. `Notifications.ts` gathers the facts, runs these, and makes
 * the calls they ask for.
 *
 * The message and reaction notification tables and wording live in
 * `@zeke/shared/notificationRules` (`shouldNotifyForMessage`,
 * `shouldNotifyForReaction`, `effectiveRule`, `takesWithoutMention`),
 * shared with the server's mobile pushes so a phone and this computer
 * decide alike. This file adds the cheap early stages, memory and badge
 * counting a live desktop needs:
 *
 * 1. From the live `ChannelMessage` notice alone, with no request: someone
 *    else wrote it (a notice that does not say who, a history line's or a
 *    retry's, never notifies); the person is not looking at that channel
 *    (`watchedChannel` in `unreadLists.ts`, the facts that mark it read).
 *    The service then notes it ({@link withNoted}) and stops a notice the
 *    room sent twice: that is its mechanic, not a fact of the decision.
 *    Only a live notice gets here: what a catch-up
 *    finds after a reconnect or at start never notifies, so a computer
 *    that wakes up does not show a pile of old messages.
 *    The rule comes first of all: under "nothing" (a muted channel, or
 *    the account's Nothing) no notice goes further.
 * 2. The place: a channel or a conversation, and which one. A message the
 *    rule takes whatever it says (a main-list message under "all", one in
 *    a direct message under "direct messages and mentions") goes on; any
 *    other only when the notice's `mentions` may concern the person: their
 *    id listed, `channel`, or `here`. The person's notes never notify.
 * 3. The message itself, read through the ordinary route, for its text:
 *    decided by `shouldNotifyForMessage` / `shouldNotifyForReaction`.
 *
 * For a reaction (`MessageReacted`, which only the author's connections
 * hear), what the service remembers of reactions to that message decides
 * before reading ({@link ReactionMemoryFacts}, gathered under the one lock
 * the notification is then shown under, so nothing changes between them):
 *
 * | What is remembered of the message                  | Then                            |
 * | -------------------------------------------------- | ------------------------------- |
 * | this reactor already notified of it, any emoji     | no                              |
 * | read within a minute as nothing to notify          | no                              |
 * | its group is open (younger than a minute)          | notify from the group, no read  |
 * | none of that                                       | read it                         |
 *
 * So one person reacting to one message notifies once, whatever the emoji
 * and however often they take it back and add it again: nobody can make
 * the author's computer ping at will. That is remembered for the run, up
 * to {@link notifiedReactorsPerAccount} pairs of message and reactor per
 * account, the oldest forgotten first ({@link withReactorNotified}).
 * A read that found nothing to notify ({@link nothingInRead}: the message
 * gone, not the person's or a history line; or only this reactor's
 * reaction taken back) is remembered for
 * {@link reactionGroupMillis} ({@link withReadAsNothing}), so a reaction
 * added and taken back in a loop costs the author's app at most one read
 * a minute. One read is out per message at a time; the notices of that
 * message meanwhile wait for it and decide with it (`Notifications.ts`).
 *
 * Read, the message must be the person's, still there and not a history
 * line, with the reaction still on it ({@link stillReacted}).
 * Several reactions to one message in a minute make one notification
 * ({@link withReaction}). A reaction taken back notifies nobody (the
 * server sends no notice for it) and leaves a notification already shown
 * as it is. A reaction never counts on the Dock or as unread.
 *
 * An edit that newly mentioned the person (the live `MessagesChanged`,
 * with the message and the new mention rows) goes through the same
 * stages, but only ever as a mention (`editChange`): an edit is no new
 * message, so no setting takes it whatever it says. And only when the
 * person's mention row was added by that very edit (the read message's
 * `mentionChange` is the notice's `change`): an `@channel` or `@here` the
 * edit added also reaches people who kept a row from before, whom the
 * send or an earlier edit already told.
 *
 * "Pause notifications" (the account's `pausedUntil`) silences every
 * notification of the account, a message's, an edit's and a reaction's,
 * banner and sound alike, before any other stage, while its end is ahead
 * (`paused`, which `Notifications.ts` reads against the clock each time it
 * decides, so a pause ends by itself, with no save). It changes no badge
 * and no unread count, and what arrived meanwhile never notifies later.
 *
 * Both settings must be known before anything notifies: the account's
 * once its first load answered (`NotificationSettings`), a channel's once
 * a `channel-sequences` answer for its workspace arrived (`Unread`). Until
 * then a muted channel would look like any other, so `Notifications`
 * shows nothing. A channel the answer does not list (a public channel only
 * viewed, one joined, or a conversation that reached the person since)
 * has no setting of its own here: it is `not-in-channel`, which
 * {@link effectiveRule} never lets go further than "direct messages and
 * mentions", so "All new messages" takes only channels the person is in.
 *
 * The Dock's badge is the number of unread direct messages and unread
 * mentions in channels, over every workspace `Unread` knows
 * ({@link badgeCount}), by `badgeCountOfChannel` in
 * `@zeke/shared/unreadCounts`: the rule a phone's icon badge, counted by
 * the server, follows too.
 */

/** The place of a channel as the channel lists hold it. */
export const placeOfChannel = (channel: ChannelView): NotifyPlace =>
  channel.conversation === null
    ? { kind: "channel", name: channel.name }
    : { kind: "conversation", isNotes: channel.conversation.isNotes };

/** What the message read from the server says, for stage 3. */
export interface ReadMessageFacts {
  /** `null` for an account that no longer exists. */
  readonly authorUserId: string | null;
  readonly isHistoryLine: boolean;
  /** The server's own answer to "does it mention the person reading". */
  readonly mentionsReader: boolean;
  /**
   * The change of the edit that added the reader's mention row (the
   * server's `mentionChange`): `null` when a send wrote it, or with none.
   */
  readonly mentionChange: number | null;
  /**
   * For a reaction's notice, whether the reaction is still on the message
   * as read ({@link stillReacted}); `undefined` for any other notice.
   */
  readonly reactionStillThere?: boolean | undefined;
}

/** Everything {@link notifyDecision} weighs. */
export interface NotifyFacts {
  /** The account's person: an account id is their user id. */
  readonly ownUserId: string;
  /** Who wrote it, as the notice says; `undefined` when it does not say. */
  readonly authorUserId?: string | null | undefined;
  /** Who it counts as a mention for, as the notice says; `undefined` for nobody. */
  readonly mentions?: LiveMentionNotice | undefined;
  /** Whether it shows in the main list (not a plain reply), as the notice says. */
  readonly inMainList?: boolean | undefined;
  /**
   * For an edit's notice, the edit's change number: it notifies only as a
   * mention (an edit is no new message for any setting to take), and only
   * when the person's mention row was added by this change. `undefined`
   * for a new message.
   */
  readonly editChange?: number | undefined;
  /**
   * For a reaction's notice, who reacted: then it notifies the message's
   * author by the reaction's rule (see the top of this file), never as a
   * message. `undefined` for any other notice.
   */
  readonly reactorUserId?: string | undefined;
  /**
   * For a reaction's notice, what the service remembers of reactions to
   * its message, gathered when the decision asks (`recall`); `undefined`
   * before.
   */
  readonly reactionMemory?: ReactionMemoryFacts | undefined;
  /** Whether the person is looking at its channel now. */
  readonly watched: boolean;
  /** The place, once looked up; `undefined` before, or when it could not be found. */
  readonly place?: NotifyPlace | undefined;
  /** The message, once read; `undefined` before. */
  readonly message?: ReadMessageFacts | undefined;
}

/** What the service remembers of reactions to one message: see the top of this file. */
export interface ReactionMemoryFacts {
  /** This reactor already notified the person of this message, with any emoji. */
  readonly reactorNotified: boolean;
  /**
   * The message, or this reactor's reaction on it, was read within
   * {@link reactionGroupMillis} as nothing to notify.
   */
  readonly readAsNothing: boolean;
  /** A group of the message is open: a reaction joins it, shown from what it kept. */
  readonly groupOpen: boolean;
}

/**
 * What to do next: nothing (`no`), look the place up (`find-place`),
 * gather what is remembered of the reactions to the message (`recall`),
 * read the message (`read-it`), or show the notification (`notify`).
 */
export type NotifyAnswer = "no" | "find-place" | "recall" | "read-it" | "notify";

/** Whether `mentions` may name the person `ownUserId`. */
const mayMention = (mentions: LiveMentionNotice | undefined, ownUserId: string) =>
  mentions !== undefined &&
  (mentions.userIds.includes(ownUserId) || mentions.channel || mentions.here);

/** The decision: what to do next with a notice, by `rule`, in the stages at the top of this file. */
export const notifyDecision = (rule: NotifyRule, facts: NotifyFacts): NotifyAnswer => {
  if (rule.paused) {
    return "no";
  }
  const decides = effectiveRule(rule);
  if (decides === "nothing") {
    return "no";
  }
  const { reactorUserId } = facts;
  if (reactorUserId !== undefined) {
    // A reaction: by its own rule (the table at the top of this file).
    if (!rule.reactions || rule.notifyAbout === "nothing" || reactorUserId === facts.ownUserId) {
      return "no";
    }
  } else if (facts.authorUserId === undefined || facts.authorUserId === facts.ownUserId) {
    return "no";
  }
  if (facts.watched) {
    return "no";
  }
  const { place, message } = facts;
  if (place === undefined) {
    return "find-place";
  }
  if (place.kind === "conversation" && place.isNotes) {
    return "no";
  }
  if (reactorUserId !== undefined) {
    const memory = facts.reactionMemory;
    if (memory === undefined) {
      return "recall";
    }
    if (memory.reactorNotified || memory.readAsNothing) {
      return "no";
    }
    if (message !== undefined) {
      return message.reactionStillThere === true &&
        shouldNotifyForReaction({
          rule,
          recipientUserId: facts.ownUserId,
          authorUserId: message.authorUserId,
          reactorUserId,
          place,
          isHistoryLine: message.isHistoryLine,
        })
        ? "notify"
        : "no";
    }
    return memory.groupOpen ? "notify" : "read-it";
  }
  const isEdit = facts.editChange !== undefined;
  const takenAnyway = !isEdit && takesWithoutMention(decides, place, facts.inMainList ?? false);
  if (!takenAnyway && !mayMention(facts.mentions, facts.ownUserId)) {
    return "no";
  }
  if (message === undefined) {
    return "read-it";
  }
  return shouldNotifyForMessage({
    rule,
    recipientUserId: facts.ownUserId,
    authorUserId: message.authorUserId,
    place,
    inMainList: facts.inMainList ?? false,
    isHistoryLine: message.isHistoryLine,
    isEdit,
    mentionsRecipient: isEdit
      ? message.mentionsReader && message.mentionChange === facts.editChange
      : message.mentionsReader,
  })
    ? "notify"
    : "no";
};

/**
 * The sequences already decided, per channel (`channelKeyText`), newest
 * last: so a notice the room sends twice notifies once.
 */
export type Noted = ReadonlyMap<string, ReadonlyArray<number>>;

/** How many sequences are remembered per channel, and how many channels. */
export const notedPerChannel = 20;
export const notedChannels = 200;

export const isNoted = (noted: Noted, key: ChannelKey, sequence: number) =>
  noted.get(channelKeyText(key))?.includes(sequence) ?? false;

/**
 * `noted` with `sequence` of `key` remembered, keeping at most
 * {@link notedPerChannel} per channel and {@link notedChannels} channels
 * (the channel noted least recently goes first): a notice older than
 * those would be old enough not to matter.
 */
export const withNoted = (noted: Noted, key: ChannelKey, sequence: number): Noted => {
  const text = channelKeyText(key);
  const sequences = [...(noted.get(text) ?? []).filter((known) => known !== sequence), sequence];
  const next = new Map(noted);
  // Deleted and set again, so the channel moves to the end of the order.
  next.delete(text);
  next.set(text, sequences.slice(-notedPerChannel));
  while (next.size > notedChannels) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    next.delete(oldest);
  }
  return next;
};

/**
 * The least time between two `GET channels` of one workspace for places:
 * after one that failed (a network blip must not stop a workspace's
 * notifications for the run, nor make a request per notice), and before a
 * notice asks again for a channel a successful one answered without (a
 * hidden conversation that came back).
 */
export const placesLoadGapMillis = 30_000;

/** What is known of a workspace's `GET channels` for places. */
export interface PlacesLoads {
  /** The channels the last successful answer left out. */
  readonly missingAfterLoad: ReadonlySet<string>;
  /** When the last one was sent, by the clock, and whether it failed; `undefined` before any. */
  readonly last: { readonly at: number; readonly failed: boolean } | undefined;
}

export const noPlacesLoads: PlacesLoads = { missingAfterLoad: new Set(), last: undefined };

/**
 * Which of the `lacking` channels (known neither on screen nor in the
 * cache) a `GET channels` may ask for now: none within
 * {@link placesLoadGapMillis} of a failed one; else each the last answer
 * did not leave out, and, for a notice (`fromNotice`, not the badge), one
 * it left out once that gap has passed.
 */
export const channelsToAsk = (
  loads: PlacesLoads,
  lacking: ReadonlyArray<string>,
  fromNotice: boolean,
  now: number,
): ReadonlyArray<string> => {
  const gapPassed = loads.last === undefined || now - loads.last.at >= placesLoadGapMillis;
  if (loads.last?.failed === true && !gapPassed) {
    return [];
  }
  return lacking.filter(
    (channelId) => !loads.missingAfterLoad.has(channelId) || (fromNotice && gapPassed),
  );
};

/**
 * `text` with `&`, `<` and `>` written as entities. For Linux only: its
 * notification servers may read a body as markup, where a message's `<b>`
 * or `<a href>` would be shown as such; macOS and Windows show the body as
 * written, so it is left alone there.
 */
export const escapedForMarkup = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * Whether `reactorUserId`'s `emoji` is still on a message whose reactions
 * read `reactions` (as the person, its author, reads them): the person is
 * named, or the emoji has more people than it names (the others are not
 * named past `maxReactionPeopleNamed`), so it may be them. A reaction
 * taken back before the message was read notifies nobody.
 */
export const stillReacted = (
  reactions: ReadonlyArray<MessageReaction>,
  emoji: string,
  reactorUserId: string,
) => {
  const reaction = reactions.find((candidate) => candidate.emoji === emoji);
  if (reaction === undefined) {
    return false;
  }
  const unnamed = reaction.count - reaction.people.length - (reaction.reacted ? 1 : 0);
  return reaction.people.some((person) => person.userId === reactorUserId) || unnamed > 0;
};

/**
 * The name of `userId` as a message's reactions name them, if they do;
 * `undefined` when the reactions do not (past `maxReactionPeopleNamed`).
 */
export const reactorNameIn = (reactions: ReadonlyArray<MessageReaction>, userId: string) => {
  for (const reaction of reactions) {
    const person = reaction.people.find((candidate) => candidate.userId === userId);
    if (person !== undefined) {
      return person.name;
    }
  }
  return undefined;
};

/** How long reactions to one message make one notification, from the first. */
export const reactionGroupMillis = 60_000;

/**
 * What a reaction's notification shows of the person's message, and where
 * its click goes: kept in its group from the group's one read.
 */
export interface ReactedMessage {
  readonly text: string;
  readonly mentions: MessageMentions | null;
  readonly target: NotificationTarget;
}

/**
 * The reactions to one message within {@link reactionGroupMillis} of the
 * first, which make one notification: shown at the first, and replaced in
 * place (the same `id`) by each one after it.
 */
export interface ReactionGroup {
  /** The notification's id, which a replacement repeats so the system shows one. */
  readonly id: string;
  /** When the first reaction of the group came, by the clock. */
  readonly startedAt: number;
  /** Who reacted, each once, the first first. */
  readonly reactors: ReadonlyArray<string>;
  /** The first reactor's name, or `null` when the app could not know it. */
  readonly firstReactorName: string | null;
  /** The emoji, each once, in the order they came. */
  readonly emoji: ReadonlyArray<string>;
  /**
   * The message as the first reaction's read gave it: the reactions after
   * it within the minute are shown from this, unread (see
   * {@link openReactionGroup}).
   */
  readonly message: ReactedMessage;
}

/** The groups by {@link reactionGroupKey}. */
export type ReactionGroups = ReadonlyMap<string, ReactionGroup>;

/** The key of a message's group: per account (the person), channel and message. */
export const reactionGroupKey = (key: ChannelKey, messageId: string) =>
  JSON.stringify([channelKeyText(key), messageId]);

/** Whether `group` still takes reactions at `now`: younger than {@link reactionGroupMillis}. */
const isOpen = (group: ReactionGroup, now: number) => now - group.startedAt < reactionGroupMillis;

/**
 * The group of the message of `groupKey` while it still takes reactions
 * at `now`, else `undefined`. While it is open, a reaction to that message
 * is shown from what the group kept, without reading the message again:
 * fifty people reacting within the minute cost one read, not fifty. The
 * trade: a reaction taken back within the minute still counts in the
 * combined notification, and the text shown is the text as first read
 * (an edit or a delete within the minute is not seen; the app hears no
 * delete with an id, so the kept text lives no longer than the minute).
 */
export const openReactionGroup = (groups: ReactionGroups, groupKey: string, now: number) => {
  const group = groups.get(groupKey);
  return group !== undefined && isOpen(group, now) ? group : undefined;
};

/** `groups` without the group of `groupKey`, if it is still the one under `id`. */
export const withoutReactionGroup = (
  groups: ReactionGroups,
  groupKey: string,
  id: string,
): ReactionGroups => {
  if (groups.get(groupKey)?.id !== id) {
    return groups;
  }
  const next = new Map(groups);
  next.delete(groupKey);
  return next;
};

/**
 * `groups` with a reaction to the message of `groupKey` taken in, at
 * `now`: added to its group while that is younger than
 * {@link reactionGroupMillis} (`replaces`: the notification shown is
 * replaced), else a new group under `newId`, keeping `message`. Groups
 * past the minute are forgotten. This is the whole rule: the first reaction shows at once,
 * and the ones after it within the minute replace it with combined words,
 * so a message gets one notification per minute however many react.
 */
export const withReaction = (
  groups: ReactionGroups,
  groupKey: string,
  reaction: {
    readonly reactorUserId: string;
    readonly reactorName: string | null;
    readonly emoji: string;
  },
  now: number,
  newId: string,
  message: ReactedMessage,
): {
  readonly group: ReactionGroup;
  readonly replaces: boolean;
  /** Whether the group changed: false for a reactor and an emoji it holds already. */
  readonly changed: boolean;
  readonly groups: ReactionGroups;
} => {
  const next = new Map([...groups].filter(([, group]) => isOpen(group, now)));
  const known = next.get(groupKey);
  const group: ReactionGroup =
    known === undefined
      ? {
          id: newId,
          startedAt: now,
          reactors: [reaction.reactorUserId],
          firstReactorName: reaction.reactorName,
          emoji: [reaction.emoji],
          message,
        }
      : {
          ...known,
          reactors: known.reactors.includes(reaction.reactorUserId)
            ? known.reactors
            : [...known.reactors, reaction.reactorUserId],
          emoji: known.emoji.includes(reaction.emoji)
            ? known.emoji
            : [...known.emoji, reaction.emoji],
        };
  next.set(groupKey, group);
  const changed =
    known === undefined || group.reactors !== known.reactors || group.emoji !== known.emoji;
  return { group, replaces: known !== undefined, changed, groups: next };
};

/**
 * What a reaction's read says there is nothing to notify about, for a
 * minute: the whole `message` (`undefined`: gone; not the person's,
 * `ownUserId`'s; a history line), or only this reactor's reaction on it
 * (taken back); `undefined` when there may be something. A read with no
 * answer (failed or stopped) never comes here: it remembers nothing.
 */
export const nothingInRead = (
  message: ReadMessageFacts | undefined,
  ownUserId: string,
): "message" | "reactor" | undefined => {
  if (message === undefined || message.isHistoryLine || message.authorUserId !== ownUserId) {
    return "message";
  }
  return message.reactionStillThere === true ? undefined : "reactor";
};

/**
 * The reads with nothing to notify, by message, or by message and
 * reactor, with when they were read: kept for {@link reactionGroupMillis}.
 */
export type ReadAsNothing = ReadonlyMap<string, number>;

/** How many reads with nothing to notify are kept at most; the oldest go first. */
export const readAsNothingMax = 1_000;

/** The key of a read with nothing to notify: the message's, or with `reactorUserId` that reactor's. */
const readAsNothingKey = (key: ChannelKey, messageId: string, reactorUserId: string | null) =>
  JSON.stringify([channelKeyText(key), messageId, reactorUserId]);

/**
 * Whether message `messageId` of `key`, or `reactorUserId`'s reaction on
 * it, was read as nothing to notify within {@link reactionGroupMillis} of `now`.
 */
export const wasReadAsNothing = (
  memory: ReadAsNothing,
  key: ChannelKey,
  messageId: string,
  reactorUserId: string,
  now: number,
) =>
  [null, reactorUserId].some((who) => {
    const at = memory.get(readAsNothingKey(key, messageId, who));
    return at !== undefined && now - at < reactionGroupMillis;
  });

/**
 * `memory` with message `messageId` of `key` (with `reactorUserId`, only
 * that reactor's reaction on it) read as nothing to notify at `now`,
 * forgetting those past {@link reactionGroupMillis} and, past
 * {@link readAsNothingMax}, the oldest.
 */
export const withReadAsNothing = (
  memory: ReadAsNothing,
  key: ChannelKey,
  messageId: string,
  reactorUserId: string | null,
  now: number,
): ReadAsNothing => {
  const text = readAsNothingKey(key, messageId, reactorUserId);
  const kept = [...memory].filter(
    ([known, at]) => known !== text && now - at < reactionGroupMillis,
  );
  kept.push([text, now]);
  return new Map(kept.slice(-readAsNothingMax));
};

/**
 * Who already notified the person of which message: per account, the
 * pairs of message and reactor ({@link notifiedReactorKey}), oldest first.
 */
export type NotifiedReactors = ReadonlyMap<string, ReadonlySet<string>>;

/** How many pairs of message and reactor are remembered per account, for the run. */
export const notifiedReactorsPerAccount = 5_000;

/** The pair of `reactorUserId` and the message `messageId` of `key`. */
const notifiedReactorKey = (key: ChannelKey, messageId: string, reactorUserId: string) =>
  JSON.stringify([key.workspaceId, key.channelId, messageId, reactorUserId]);

/** Whether `reactorUserId` already notified `key`'s account of message `messageId`. */
export const hasReactorNotified = (
  notified: NotifiedReactors,
  key: ChannelKey,
  messageId: string,
  reactorUserId: string,
) => notified.get(key.accountId)?.has(notifiedReactorKey(key, messageId, reactorUserId)) ?? false;

/**
 * `notified` with `reactorUserId` remembered as having notified `key`'s
 * account of message `messageId`, keeping at most
 * {@link notifiedReactorsPerAccount} per account, the oldest forgotten.
 */
export const withReactorNotified = (
  notified: NotifiedReactors,
  key: ChannelKey,
  messageId: string,
  reactorUserId: string,
): NotifiedReactors => {
  const pair = notifiedReactorKey(key, messageId, reactorUserId);
  const pairs = [...(notified.get(key.accountId) ?? [])].filter((known) => known !== pair);
  pairs.push(pair);
  return new Map(notified).set(key.accountId, new Set(pairs.slice(-notifiedReactorsPerAccount)));
};

/** What a reaction's notification is made from. */
export interface ReactionContentFacts {
  /** The account's "Show the message in each notification": off, the text is left out. */
  readonly showMessage: boolean;
  readonly place: NotifyPlace;
  readonly workspaceName: string;
  /** The group, with the person's message reacted to (`group.message`). */
  readonly group: ReactionGroup;
}

/**
 * The notification of reactions to the person's message: the group's
 * first reactor, how many reacted and their emoji, worded by the shared
 * rule (`reactionNotificationContent` in `@zeke/shared/notificationRules`):
 * "Priya and 3 others reacted 🎉 👍 in # general"; with "Show the message"
 * off, the body is empty.
 */
export const reactionContent = (facts: ReactionContentFacts): NotificationContent =>
  reactionNotificationContent({
    showMessage: facts.showMessage,
    place: facts.place,
    workspaceName: facts.workspaceName,
    firstReactorName: facts.group.firstReactorName,
    reactorCount: facts.group.reactors.length,
    emoji: facts.group.emoji,
    text: facts.group.message.text,
    mentions: facts.group.message.mentions,
  });

/** Where a notification's click takes the person. */
export interface NotificationTarget {
  readonly key: ChannelKey;
  readonly messageId: string;
  /** For a plain reply (not in the main list), its thread's parent, which opens; else `null`. */
  readonly threadParentId: string | null;
  /** When `true` (e.g. a saved reminder for an older message), page back to load `messageId`. */
  readonly pageBack?: boolean | undefined;
}

/**
 * The Dock's badge: strictly over `activeAccountId`'s workspaces in `view`
 * (0 when `activeAccountId` is `null`), the unread count of each conversation
 * (its mention count when it is muted) and the mention count of each channel
 * (see the top of this file). `placeOf` says which a channel is; one it does
 * not know counts nothing and is listed in `unknown`, by workspace, for the
 * caller to look up and count again.
 */
export const badgeCount = (
  view: UnreadView,
  placeOf: (key: ChannelKey) => NotifyPlace | undefined,
  activeAccountId: string | null,
): {
  readonly count: number;
  readonly unknown: ReadonlyArray<{ readonly accountId: string; readonly workspaceId: string }>;
} => {
  if (activeAccountId === null) {
    return { count: 0, unknown: [] };
  }
  let count = 0;
  const unknown: Array<{ readonly accountId: string; readonly workspaceId: string }> = [];
  for (const workspace of view.workspaces) {
    if (workspace.accountId !== activeAccountId) {
      continue;
    }
    let lacksOne = false;
    const muted = new Set(
      workspace.notifySettings
        .filter((entry) => isMutedSetting(entry.setting))
        .map((entry) => entry.channelId),
    );
    for (const channel of workspace.channels) {
      const place = placeOf({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        channelId: channel.channelId,
      });
      if (place === undefined) {
        lacksOne = true;
      } else {
        count += badgeCountOfChannel({
          isConversation: place.kind === "conversation",
          muted: muted.has(channel.channelId),
          unreadCount: channel.unreadCount,
          mentionCount: channel.mentionCount,
        });
      }
    }
    if (lacksOne) {
      unknown.push({ accountId: workspace.accountId, workspaceId: workspace.workspaceId });
    }
  }
  return { count, unknown };
};

/** What the Dock's badge says for `count`: nothing at 0, "99+" past 99, as the app's badges. */
export const badgeText = (count: number) => (count === 0 ? "" : unreadCountLabel(count));
