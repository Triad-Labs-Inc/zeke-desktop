import type { ChannelView, LiveMentionNotice, MessageMentions, UnreadView } from "@zeke/shared";
import { spacedChannelName } from "@zeke/shared/channelNames";
import { plainMentionText } from "@zeke/shared/mentionClaims";
import { unreadCountLabel } from "@zeke/shared/unreadCounts";
import { type ChannelKey, channelKeyText } from "../channelKey.ts";

/**
 * The rules of desktop notifications and of the Dock's badge, as pure
 * functions. `Notifications.ts` gathers the facts, runs these, and makes
 * the calls they ask for.
 *
 * Whether a message notifies is one decision, {@link notifyDecision}, over
 * the facts and a rule ({@link NotifyRule}). Today there is one rule, the
 * default: direct messages and mentions. A later setting will add others
 * ("All new messages", "Nothing", a channel's own setting) as more rules
 * and more facts, without a second decision.
 *
 * The decision is made in stages, each as cheap as the facts it needs,
 * so most notices end at the first:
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
 * 2. The place: a channel or a conversation, and which one. A
 *    conversation that is not the person's notes may notify; a channel
 *    only when the notice's `mentions` may concern the person: their id
 *    listed, `channel`, or `here`.
 * 3. The message itself, read through the ordinary route: in a channel it
 *    notifies only if the server says it counts as a mention for the
 *    person (`mentionsReader`), which alone knows whether an `@here`
 *    reached them. A history line never notifies.
 *
 * The Dock's badge is the number of unread direct messages and unread
 * mentions in channels, over every workspace `Unread` knows
 * ({@link badgeCount}): what the sidebar's badges count, the unread count
 * of a conversation and the mention count of a channel.
 */

/** Which messages notify. Only the default exists today; see the top of this file. */
export type NotifyRule = "direct-messages-and-mentions";

export const defaultNotifyRule: NotifyRule = "direct-messages-and-mentions";

/** What kind of place a message is in, as far as notifications care. */
export type NotifyPlace =
  | { readonly kind: "channel"; readonly name: string }
  | { readonly kind: "conversation"; readonly isNotes: boolean };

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
}

/** Everything {@link notifyDecision} weighs. */
export interface NotifyFacts {
  /** The account's person: an account id is their user id. */
  readonly ownUserId: string;
  /** Who wrote it, as the notice says; `undefined` when it does not say. */
  readonly authorUserId?: string | null | undefined;
  /** Who it counts as a mention for, as the notice says; `undefined` for nobody. */
  readonly mentions?: LiveMentionNotice | undefined;
  /** Whether the person is looking at its channel now. */
  readonly watched: boolean;
  /** The place, once looked up; `undefined` before, or when it could not be found. */
  readonly place?: NotifyPlace | undefined;
  /** The message, once read; `undefined` before. */
  readonly message?: ReadMessageFacts | undefined;
}

/**
 * What to do next: nothing (`no`), look the place up (`find-place`), read
 * the message (`read-it`), or show the notification (`notify`).
 */
export type NotifyAnswer = "no" | "find-place" | "read-it" | "notify";

/** Whether `mentions` may name the person `ownUserId`. */
const mayMention = (mentions: LiveMentionNotice | undefined, ownUserId: string) =>
  mentions !== undefined &&
  (mentions.userIds.includes(ownUserId) || mentions.channel || mentions.here);

/** The default rule, in the stages at the top of this file. */
const directMessagesAndMentions = (facts: NotifyFacts): NotifyAnswer => {
  if (facts.authorUserId === undefined || facts.authorUserId === facts.ownUserId) {
    return "no";
  }
  if (facts.watched) {
    return "no";
  }
  const { place, message } = facts;
  if (place === undefined) {
    return "find-place";
  }
  const isDirect = place.kind === "conversation" && !place.isNotes;
  if (!isDirect && (place.kind !== "channel" || !mayMention(facts.mentions, facts.ownUserId))) {
    return "no";
  }
  if (message === undefined) {
    return "read-it";
  }
  if (message.isHistoryLine || message.authorUserId === facts.ownUserId) {
    return "no";
  }
  return isDirect || message.mentionsReader ? "notify" : "no";
};

/** Each rule's decision: a new rule must add its own here. */
const decisions: Readonly<Record<NotifyRule, (facts: NotifyFacts) => NotifyAnswer>> = {
  "direct-messages-and-mentions": directMessagesAndMentions,
};

/** The decision: what to do next with a notice, by `rule`. */
export const notifyDecision = (rule: NotifyRule, facts: NotifyFacts): NotifyAnswer =>
  decisions[rule](facts);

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

/** The longest body a notification shows, in characters; longer is cut with "…". */
export const bodyMaxLength = 200;

/** What a notification shows. */
export interface NotificationContent {
  readonly title: string;
  readonly subtitle: string;
  readonly body: string;
}

/** What the content is made from. */
export interface ContentFacts {
  readonly place: NotifyPlace;
  readonly workspaceName: string;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly text: string;
  readonly mentions: MessageMentions | null;
}

/**
 * `name` as it may stand in a title: without control characters, line
 * breaks and the invisible format characters (bidirectional overrides,
 * zero-width marks), so a person's or a channel's name cannot fake or hide
 * the "in # channel" part. One left empty reads `fallback`.
 */
export const plainName = (name: string, fallback: string) => {
  const plain = name
    // Line breaks and tabs read as a space; other controls and format characters go.
    .replace(/[\t\n\r\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain === "" ? fallback : plain;
};

/**
 * `text` with `&`, `<` and `>` written as entities. For Linux only: its
 * notification servers may read a body as markup, where a message's `<b>`
 * or `<a href>` would be shown as such; macOS and Windows show the body as
 * written, so it is left alone there.
 */
export const escapedForMarkup = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** `text` cut to at most `max` characters, a cut one ending with "…"; never splits a character. */
const cut = (text: string, max: number) => {
  const characters = Array.from(text);
  return characters.length <= max
    ? text
    : `${characters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
};

/**
 * The notification of a message: "Grace in # design" (a direct message:
 * "Grace"), the workspace's name below it, and the text, plain, with each
 * mention written as people read it ("@Ada", "@channel", "@here"; a person
 * the message does not name, "@unknown", as the window shows it), cut to
 * {@link bodyMaxLength}.
 */
export const notificationContent = (facts: ContentFacts): NotificationContent => {
  const sender = plainName(facts.authorName ?? "", "Deleted account");
  const people = facts.mentions?.people ?? [];
  const text = plainMentionText(
    facts.text,
    (userId) => people.find((person) => person.userId === userId)?.name,
  );
  return {
    title:
      facts.place.kind === "channel"
        ? `${sender} in ${spacedChannelName(plainName(facts.place.name, "channel"))}`
        : sender,
    subtitle: facts.workspaceName,
    body: cut(text.trim(), bodyMaxLength),
  };
};

/** Where a notification's click takes the person. */
export interface NotificationTarget {
  readonly key: ChannelKey;
  readonly messageId: string;
  /** For a plain reply (not in the main list), its thread's parent, which opens; else `null`. */
  readonly threadParentId: string | null;
}

/**
 * The Dock's badge: over every workspace `view` lists, the unread count of
 * each conversation and the mention count of each channel (see the top of
 * this file). `placeOf` says which a channel is; one it does not know
 * counts nothing and is listed in `unknown`, by workspace, for the caller
 * to look up and count again.
 */
export const badgeCount = (
  view: UnreadView,
  placeOf: (key: ChannelKey) => NotifyPlace | undefined,
): {
  readonly count: number;
  readonly unknown: ReadonlyArray<{ readonly accountId: string; readonly workspaceId: string }>;
} => {
  let count = 0;
  const unknown: Array<{ readonly accountId: string; readonly workspaceId: string }> = [];
  for (const workspace of view.workspaces) {
    let lacksOne = false;
    for (const channel of workspace.channels) {
      const place = placeOf({
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        channelId: channel.channelId,
      });
      if (place === undefined) {
        lacksOne = true;
      } else {
        count += place.kind === "conversation" ? channel.unreadCount : channel.mentionCount;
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
