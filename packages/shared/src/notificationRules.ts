import { spacedChannelName } from "./channelNames.ts";
import { plainMessageText } from "./mentionClaims.ts";
import {
  type ChannelNotify,
  defaultChannelNotify,
  defaultNotificationSettings,
  type NotifyAbout,
} from "./notifySettings.ts";
import { sentByAgentLine } from "./sentByAgent.ts";

/**
 * Whether a message or a reaction notifies someone, and what the
 * notification says, as pure functions without Effect: the desktop app
 * (`notificationRules.ts` in its main process) and the server's mobile
 * pushes (`listPushRecipientsForMessage` in `@zeke/db`) both decide with
 * these, so a phone and a computer never disagree about one message.
 *
 * Two settings decide ({@link NotifyRule}): the account's "Notify me
 * about" and the channel's own setting, which wins over the account's in
 * both directions ({@link effectiveRule}):
 *
 * | Channel's setting | Account's setting            | Notifies for                         |
 * | ----------------- | ---------------------------- | ------------------------------------ |
 * | Nothing (mute)    | any                          | nothing                              |
 * | All new messages  | any                          | every main-list message, a mention   |
 * | Mentions only     | any                          | a mention                            |
 * | My usual setting  | All new messages             | every main-list message, a mention   |
 * | My usual setting  | Direct messages and mentions | a direct message, a mention          |
 * | My usual setting  | Nothing                      | nothing                              |
 *
 * A mention is what the server's `message_mentions` rows say mentions the
 * person, `@channel` and `@here` included. A plain reply in a thread (not
 * also sent to the main list) notifies only as a mention, under every
 * setting. The person's notes, their own messages, history lines and
 * anything while "Pause notifications" is on never notify.
 *
 * A reaction someone else added to the person's own message has a rule of
 * its own ({@link shouldNotifyForReaction}): "Reactions to my messages"
 * on, the channel not muted, and the account's "Notify me about" not
 * "Nothing", even in a channel set to notify.
 */

/** The person's two settings for one channel: see the top of this file. */
export interface NotifyRule {
  /** The account's "Notify me about". */
  readonly notifyAbout: NotifyAbout;
  /**
   * The channel's own setting; `usual` defers to the account's.
   * `not-in-channel`: a channel the person is not known to be in, which
   * has none; {@link effectiveRule} never lets it go further than "direct
   * messages and mentions".
   */
  readonly channel: ChannelNotify | "not-in-channel";
  /** The account's "Reactions to my messages". */
  readonly reactions: boolean;
  /** Whether the account's notifications are paused now (`isNotificationsPaused`). */
  readonly paused: boolean;
}

/** The rule of someone who never changed a setting. */
export const defaultNotifyRule: NotifyRule = {
  notifyAbout: defaultNotificationSettings.notifyAbout,
  channel: defaultChannelNotify,
  reactions: defaultNotificationSettings.notifyReactions,
  paused: false,
};

/** What a rule comes down to: the channel's setting, or the account's for `usual`. */
export type EffectiveRule = NotifyAbout | Exclude<ChannelNotify, typeof defaultChannelNotify>;

/**
 * The setting that decides, by the table at the top of this file. A
 * channel the person is not known to be in follows the account's, but
 * never "All new messages": only a direct message or a mention.
 */
export const effectiveRule = (rule: NotifyRule): EffectiveRule => {
  if (rule.channel === "not-in-channel") {
    return rule.notifyAbout === "all" ? "direct-and-mentions" : rule.notifyAbout;
  }
  return rule.channel === defaultChannelNotify ? rule.notifyAbout : rule.channel;
};

/** What kind of place a message is in, as far as notifications care. */
export type NotifyPlace =
  | { readonly kind: "channel"; readonly name: string }
  | { readonly kind: "conversation"; readonly isNotes: boolean };

/**
 * Whether `rule` takes a message whatever it says, before any mention: a
 * main-list message under "all", one in a direct message under "direct
 * messages and mentions". A plain reply never is (see the top of this file).
 */
export const takesWithoutMention = (
  rule: EffectiveRule,
  place: NotifyPlace,
  inMainList: boolean,
): boolean => {
  if (!inMainList) {
    return false;
  }
  if (rule === "all") {
    return true;
  }
  return rule === "direct-and-mentions" && place.kind === "conversation";
};

const isNotesPlace = (place: NotifyPlace) => place.kind === "conversation" && place.isNotes;

/**
 * Whether a message notifies `recipientUserId`, by the table at the top of
 * this file. `authorUserId` is `null` for an account deleted since or a
 * person only in Slack: someone else. An edit (`isEdit`) is no new
 * message, so it notifies only as a mention; the caller passes
 * `mentionsRecipient` only for a mention that very edit added.
 */
export const shouldNotifyForMessage = (input: {
  readonly rule: NotifyRule;
  readonly recipientUserId: string;
  readonly authorUserId: string | null;
  readonly place: NotifyPlace;
  /** Whether it shows in the main list (not a plain reply). */
  readonly inMainList: boolean;
  readonly isHistoryLine: boolean;
  readonly mentionsRecipient: boolean;
  readonly isEdit?: boolean | undefined;
}): boolean => {
  const { rule } = input;
  if (rule.paused) {
    return false;
  }
  const decides = effectiveRule(rule);
  if (decides === "nothing") {
    return false;
  }
  if (input.isHistoryLine || input.authorUserId === input.recipientUserId) {
    return false;
  }
  if (isNotesPlace(input.place)) {
    return false;
  }
  if (input.isEdit === true) {
    return input.mentionsRecipient;
  }
  return takesWithoutMention(decides, input.place, input.inMainList) || input.mentionsRecipient;
};

/**
 * Whether `reactorUserId`'s reaction to a message notifies
 * `recipientUserId`, by the reaction's rule (see the top of this file):
 * only the message's author hears, never of their own reaction.
 */
export const shouldNotifyForReaction = (input: {
  readonly rule: NotifyRule;
  readonly recipientUserId: string;
  /** The message's author; `null` for an account deleted since or a person only in Slack. */
  readonly authorUserId: string | null;
  readonly reactorUserId: string;
  readonly place: NotifyPlace;
  readonly isHistoryLine: boolean;
}): boolean => {
  const { rule } = input;
  if (rule.paused || effectiveRule(rule) === "nothing") {
    return false;
  }
  if (!rule.reactions || rule.notifyAbout === "nothing") {
    return false;
  }
  if (input.isHistoryLine || input.authorUserId !== input.recipientUserId) {
    return false;
  }
  if (input.reactorUserId === input.recipientUserId) {
    return false;
  }
  return !isNotesPlace(input.place);
};

/** The longest body a notification shows, in characters; longer is cut with "…". */
export const bodyMaxLength = 200;

/** What a notification shows. An empty `body` shows no body. */
export interface NotificationContent {
  readonly title: string;
  readonly subtitle: string;
  readonly body: string;
}

/**
 * What a message mentions, with names (the server's `MessageMentions`):
 * each person's mention token reads as their name.
 */
export interface NotificationMentions {
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly channel: boolean;
  readonly here: boolean;
}

/** What a message's notification is made from. */
export interface ContentFacts {
  /** The account's "Show the message in each notification": off, the text is left out. */
  readonly showMessage: boolean;
  /** Whether the server says the message mentions the person, for the words in the text's place. */
  readonly mentionsReader: boolean;
  readonly place: NotifyPlace;
  readonly workspaceName: string;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  /** The agent that sent it as its author; `null` for none. */
  readonly sentByAgent: string | null;
  readonly text: string;
  readonly mentions: NotificationMentions | null;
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
 * A notification's title: `who` (already a plain name, maybe with words
 * after it), then "in # channel" for a channel; nothing more for any
 * conversation, one-to-one or group.
 */
const titleIn = (who: string, place: NotifyPlace) =>
  place.kind === "channel"
    ? `${who} in ${spacedChannelName(plainName(place.name, "channel"))}`
    : who;

/**
 * A message's `text` as a notification's body shows it: plain, each
 * mention by the name `mentions` gives it ("@unknown" for one it does not
 * name), trimmed.
 */
const plainTextOf = (text: string, mentions: NotificationMentions | null) => {
  const people = mentions?.people ?? [];
  return plainMessageText(
    text,
    (userId) => people.find((person) => person.userId === userId)?.name,
  ).trim();
};

/** The body in the text's place, with "Show the message" off: see {@link notificationContent}. */
const hiddenBodyOf = (facts: ContentFacts) => {
  if (facts.mentionsReader) {
    return "Mentioned you";
  }
  return facts.place.kind === "conversation" ? "Sent you a message" : "New message";
};

/**
 * The notification of a message: "Grace in # design" (a direct message:
 * "Grace"), the workspace's name below it, and the text, plain: its
 * formatting markers left out (`plainMessageText`: `**bold**` is `bold`, a
 * link its label, a list item `• item`), and each mention written as
 * people read it ("@Ada", "@channel", "@here"; a person the message does
 * not name, "@unknown"), cut to {@link bodyMaxLength}. With "Show the
 * message" off, the text is never read: the body says only "Mentioned
 * you" for a mention, "Sent you a message" for a direct message, and "New
 * message" for anything else; the title and subtitle stay as they are. One
 * an agent sent ends with "Sent by Claude Code" on a line of its own, as the
 * message does in Zeke, for which a long text is cut shorter; with "Show the
 * message" off, with "Sent by an agent".
 */
export const notificationContent = (facts: ContentFacts): NotificationContent => {
  const title = titleIn(plainName(facts.authorName ?? "", "Deleted account"), facts.place);
  // The sender's app chooses the name, so it is hidden with the text: it could say anything.
  const agent = facts.showMessage ? plainName(facts.sentByAgent ?? "", "an agent") : "an agent";
  const agentLine = facts.sentByAgent === null ? "" : sentByAgentLine(agent);
  const room = bodyMaxLength - (agentLine === "" ? 0 : Array.from(agentLine).length + 1);
  const said = facts.showMessage
    ? cut(plainTextOf(facts.text, facts.mentions), room)
    : hiddenBodyOf(facts);
  return {
    title,
    subtitle: facts.workspaceName,
    body: [said, agentLine].filter((line) => line !== "").join("\n"),
  };
};

/** The most emoji a reaction's notification shows; more end with "…". */
export const maxReactionEmojiShown = 5;

/** What a reaction's notification is made from: one reaction, or several to one message. */
export interface ReactionContentFacts {
  /** The account's "Show the message in each notification": off, the text is left out. */
  readonly showMessage: boolean;
  readonly place: NotifyPlace;
  readonly workspaceName: string;
  /** The first reactor's name, or `null` when it is not known. */
  readonly firstReactorName: string | null;
  /** How many people reacted, the first included (at least 1). */
  readonly reactorCount: number;
  /** The emoji, each once, in the order they came. */
  readonly emoji: ReadonlyArray<string>;
  /** The person's message reacted to. */
  readonly text: string;
  readonly mentions: NotificationMentions | null;
}

/**
 * The notification of reactions to the person's message, worded as a
 * message's is ({@link notificationContent}: "in # channel" for a
 * channel, nothing more for any conversation), with the emoji (each once,
 * at most {@link maxReactionEmojiShown}, then "…") in the title: "Priya
 * reacted 🎉 in # general", or, counting people, "Priya and 3 others
 * reacted 🎉 👍 in # general". The first to react is named; one not known
 * is "Someone". The workspace's name below, and the body "To your
 * message: " and the text, plain, cut to {@link bodyMaxLength}; with
 * "Show the message" off, the body is empty and the text never read.
 */
export const reactionNotificationContent = (facts: ReactionContentFacts): NotificationContent => {
  const name = plainName(facts.firstReactorName ?? "", "Someone");
  const others = facts.reactorCount - 1;
  const who =
    others <= 0 ? name : `${name} and ${String(others)} ${others === 1 ? "other" : "others"}`;
  const emoji = `${facts.emoji.slice(0, maxReactionEmojiShown).join(" ")}${
    facts.emoji.length > maxReactionEmojiShown ? " …" : ""
  }`;
  const title = titleIn(`${who} reacted ${emoji}`, facts.place);
  const body = facts.showMessage
    ? cut(`To your message: ${plainTextOf(facts.text, facts.mentions)}`, bodyMaxLength)
    : "";
  return { title, subtitle: facts.workspaceName, body };
};

/**
 * Whether doc activity in the person's Inbox (a comment, a reply or a
 * mention on a doc they may comment on, or a public link someone else
 * turned on for their doc) also notifies them: always, as a mention or a
 * reaction to their message does, unless their notifications are paused or
 * "Notify me about" is "Nothing". Who the activity concerns is the
 * Inbox's rule (`inboxDocComments.ts` in `@zeke/db`), never this one.
 */
export const shouldNotifyForDocActivity = (rule: Pick<NotifyRule, "notifyAbout" | "paused">) =>
  !rule.paused && rule.notifyAbout !== "nothing";

/** Why a doc comment reaches someone, as its Inbox item says (`docCommentInboxReasons`). */
export type DocCommentNotifyReason = "mention" | "comment" | "reply";

/** What a doc comment's notification is made from. */
export interface DocCommentContentFacts {
  readonly showMessage: boolean;
  readonly reason: DocCommentNotifyReason;
  readonly workspaceName: string;
  /** `null` for an account that no longer exists. */
  readonly authorName: string | null;
  readonly docTitle: string;
  /** The comment's or the reply's text. */
  readonly text: string;
  readonly mentions: NotificationMentions | null;
}

/**
 * The notification of a doc comment, reply or mention: "Priya commented on
 * Launch plan", "Priya replied on Launch plan", "Priya mentioned you in
 * Launch plan" (an empty title reads "Untitled"), the workspace's name
 * below, and the text, plain, cut to {@link bodyMaxLength}. With "Show
 * the message" off, the text is never read: the body says only what
 * happened.
 */
export const docCommentNotificationContent = (
  facts: DocCommentContentFacts,
): NotificationContent => {
  const who = plainName(facts.authorName ?? "", "Deleted account");
  const doc = plainName(facts.docTitle, "Untitled");
  const title =
    facts.reason === "mention"
      ? `${who} mentioned you in ${doc}`
      : facts.reason === "reply"
        ? `${who} replied on ${doc}`
        : `${who} commented on ${doc}`;
  if (!facts.showMessage) {
    const hidden =
      facts.reason === "mention"
        ? "Mentioned you in a comment"
        : facts.reason === "reply"
          ? "Replied to a comment"
          : "Commented on your doc";
    return { title, subtitle: facts.workspaceName, body: hidden };
  }
  return {
    title,
    subtitle: facts.workspaceName,
    body: cut(plainTextOf(facts.text, facts.mentions), bodyMaxLength),
  };
};

/**
 * The notification of a public link someone else turned on for the
 * person's doc: "Priya turned on a public link to Launch plan", the
 * workspace's name below, and what that means.
 */
/**
 * Whether a saved message's reminder also notifies the person's phone: it
 * is their own request, so only paused notifications hold it back (their
 * apps still show it as due). "Notify me about" is about other people's
 * activity, and does not apply.
 */
export const shouldNotifyForSavedReminder = (rule: Pick<NotifyRule, "paused">) => !rule.paused;

/**
 * The notification of a saved message's reminder: "Reminder · # design"
 * (a direct message: "Reminder · DM"), the workspace's name below it, and
 * the message's text as a message's notification shows it (its author's
 * name first); with "Show the message" off, only "Saved message".
 */
export const savedReminderNotificationContent = (facts: {
  readonly showMessage: boolean;
  readonly place: NotifyPlace;
  readonly workspaceName: string;
  readonly authorName: string | null;
  readonly text: string;
  readonly mentions: NotificationMentions | null;
}): NotificationContent => {
  const title =
    facts.place.kind === "channel"
      ? `Reminder · ${spacedChannelName(plainName(facts.place.name, "channel"))}`
      : "Reminder · DM";
  if (!facts.showMessage) {
    return { title, subtitle: facts.workspaceName, body: "Saved message" };
  }
  const text = plainTextOf(facts.text, facts.mentions);
  const who = plainName(facts.authorName ?? "", "Deleted account");
  return {
    title,
    subtitle: facts.workspaceName,
    body: cut(text === "" ? who : `${who}: ${text}`, bodyMaxLength),
  };
};

export const docPublicLinkNotificationContent = (facts: {
  readonly workspaceName: string;
  readonly enabledByName: string | null;
  readonly docTitle: string;
}): NotificationContent => ({
  title: `${plainName(facts.enabledByName ?? "", "Someone")} turned on a public link to ${plainName(facts.docTitle, "Untitled")}`,
  subtitle: facts.workspaceName,
  body: "Anyone with the link can read this doc.",
});
