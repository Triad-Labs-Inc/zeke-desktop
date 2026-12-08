import type { ChannelsViewEncoded } from "@zeke/shared";
import { conversationTitleOf } from "@zeke/shared/conversationTitles";

/**
 * How the window names conversations (direct messages) and what it says
 * about them, as pure functions. A conversation is a channel with
 * `conversation` set (see `ChannelView`); it has no name of its own, so
 * every sentence names it by its people, never with a channel's `#`.
 */

/** A channel as the channels view lists it (`ChannelEntry` in `useChannels.ts`). */
type ChannelEntry = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

export type ConversationEntry = ChannelEntry & {
  readonly conversation: NonNullable<ChannelEntry["conversation"]>;
};

export type SyncedSlackDmEntry = ConversationEntry & {
  readonly conversation: ConversationEntry["conversation"] & {
    readonly isNotes: false;
    readonly slack: NonNullable<ConversationEntry["conversation"]["slack"]>;
  };
};

export function isConversation(channel: ChannelEntry): channel is ConversationEntry {
  return channel.conversation !== null;
}

/** Whether `conversation` is a non-notes conversation synced with a Slack DM. */
export function isSyncedSlackDm(
  conversation: ConversationEntry,
): conversation is SyncedSlackDmEntry {
  return (
    !conversation.conversation.isNotes &&
    conversation.conversation.slack !== undefined &&
    conversation.conversation.slack !== null
  );
}

/** The channels of a list, without its conversations. */
export function ordinaryChannels(channels: ReadonlyArray<ChannelEntry>): Array<ChannelEntry> {
  return channels.filter((channel) => !isConversation(channel));
}

/** The conversations of a list, in its order. */
export function conversationsIn(channels: ReadonlyArray<ChannelEntry>): Array<ConversationEntry> {
  return channels.filter(isConversation);
}

/** The Zeke people of a conversation other than the person looking (`viewerId`). */
export function othersIn(conversation: ConversationEntry, viewerId: string) {
  return conversation.conversation.people.filter((person) => person.userId !== viewerId);
}

/** The Slack-only people of a conversation, in the server's order. */
export function slackPeopleIn(conversation: ConversationEntry) {
  return conversation.conversation.slackPeople ?? [];
}

/**
 * Single-pass participant breakdown for a conversation relative to `viewerId`:
 * other Zeke members, Slack-only participants, total other-people count, and
 * the single other person for a 1:1 (either Zeke or Slack-only).
 */
export function conversationParticipants(conversation: ConversationEntry, viewerId: string) {
  const others = othersIn(conversation, viewerId);
  const slackPeople = slackPeopleIn(conversation);
  return {
    others,
    slackPeople,
    otherCount: others.length + slackPeople.length,
    otherZeke: others.length === 1 && slackPeople.length === 0 ? others[0] : undefined,
    otherSlack: others.length === 0 && slackPeople.length === 1 ? slackPeople[0] : undefined,
  };
}

/**
 * The one other Zeke person of a one-to-one, or `undefined` for the notes,
 * a Slack-only one-to-one, and any group.
 */
export function otherOfOneToOne(conversation: ConversationEntry, viewerId: string) {
  return conversationParticipants(conversation, viewerId).otherZeke;
}

/**
 * The name of a channel or conversation in a sentence: "#design" for a
 * channel, the conversation's title ("Grace Hopper, Alan Turing", or
 * "Ada Lovelace (you)" for the notes) for a conversation.
 */
export function placeName(channel: ChannelEntry, viewerId: string): string {
  return isConversation(channel)
    ? conversationTitleOf(channel.conversation, viewerId)
    : `#${channel.name}`;
}

/**
 * What the channel's text box is called, and says while empty: "Message
 * #design", "Message Grace Hopper", or "Write a note" in the person's
 * notes.
 */
export function messageBoxLabel(channel: ChannelEntry, viewerId: string): string {
  if (isConversation(channel) && channel.conversation.isNotes) {
    return "Write a note";
  }
  return `Message ${placeName(channel, viewerId)}`;
}

/**
 * The label of the checkbox under a thread's text box that also shows the
 * reply in the main list: "Also send to #design", "Also send to direct
 * message", or "Also send to your notes".
 */
export function alsoSendLabel(channel: ChannelEntry): string {
  if (!isConversation(channel)) {
    return `Also send to #${channel.name}`;
  }
  return channel.conversation.isNotes ? "Also send to your notes" : "Also send to direct message";
}

/**
 * The quiet line on a reply in its thread that was also sent to the main
 * list ("Also send to" checked): "Also sent to #design", "Also sent to DM",
 * or "Also sent to your notes".
 */
export function alsoSentLabel(channel: ChannelEntry): string {
  if (!isConversation(channel)) {
    return `Also sent to #${channel.name}`;
  }
  return channel.conversation.isNotes ? "Also sent to your notes" : "Also sent to DM";
}

/** "Linus", "Linus and Grace", "Linus, Grace and Alan". */
export function namesInWords(names: ReadonlyArray<string>): string {
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The words of a history line: "Ada Lovelace added Linus and shared the
 * history", "You added Linus and Grace and started without history". The
 * person looking reads "You" as the one who added and "you" among those
 * added; an account that no longer exists reads "Someone".
 */
export function historyLineText(input: {
  readonly actorName: string | null;
  readonly actorIsYou: boolean;
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly viewerId: string;
  readonly sharedHistory: boolean;
}): string {
  const actor = input.actorIsYou ? "You" : (input.actorName ?? "Someone");
  const added = namesInWords(
    input.people.map((person) => (person.userId === input.viewerId ? "you" : person.name)),
  );
  const history = input.sharedHistory ? "shared the history" : "started without history";
  return `${actor} added ${added} and ${history}`;
}
