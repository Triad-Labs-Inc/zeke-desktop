/**
 * How a conversation (direct messages) is named for the person looking at
 * it, in a file that imports nothing, so the desktop window and the main
 * process use the same words without the window bundling Effect. A
 * conversation has no name of its own: its title is made from its people.
 *
 * - The notes space (only the person): their own name and "(you)".
 * - Any other: the other people's names, joined with ", ", in the order
 *   the server lists them.
 *
 * A notice about a conversation names it by this title, never with the
 * `#` of a channel.
 */

/** A person of a conversation, as a title needs them. */
export interface ConversationTitlePerson {
  readonly userId: string;
  readonly name: string;
}

/**
 * The title of a conversation of `people` (everyone in it, the viewer
 * included) for the viewer `viewerId`.
 */
export const conversationTitle = (
  people: ReadonlyArray<ConversationTitlePerson>,
  viewerId: string,
): string => {
  const others = people.filter((person) => person.userId !== viewerId);
  if (others.length === 0) {
    const self = people.find((person) => person.userId === viewerId);
    return `${self?.name ?? ""} (you)`;
  }
  return others.map((person) => person.name).join(", ");
};

/**
 * The send queue on the computer keeps the name of a message's channel as
 * it was when the message was written, to name it once the channel is gone
 * ("Messages not sent"). A channel's name is kept bare ("design"); a
 * conversation's title is kept after this mark, which no channel name can
 * start with (see `channelNames.ts`), so the queue's one name column says
 * which of the two it was without a column of its own.
 */
const conversationNameMark = "@";

/** The name the send queue keeps for a conversation with this title. */
export const rememberedConversationName = (title: string) => `${conversationNameMark}${title}`;

/** Whether a name the send queue kept is a conversation's. */
export const isRememberedConversation = (rememberedName: string) =>
  rememberedName.startsWith(conversationNameMark);

/**
 * A name the send queue kept, as a sentence shows it: "#design" for a
 * channel, the title for a conversation, or `undefined` when no name was
 * kept (a message written by an app that did not keep one).
 */
export const placeOfRememberedName = (rememberedName: string): string | undefined => {
  if (rememberedName === "") {
    return undefined;
  }
  return isRememberedConversation(rememberedName)
    ? rememberedName.slice(conversationNameMark.length)
    : `#${rememberedName}`;
};
