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

/** A Slack-only person of a conversation, as a title or company subtitle needs them. */
export interface ConversationTitleSlackPerson {
  readonly name: string;
  readonly external?: boolean;
  readonly company?: string | null;
}

/**
 * The title of a conversation of `people` (everyone in it, the viewer
 * included) and optional `slackPeople` (participants only in Slack) for the
 * viewer `viewerId`.
 */
export const conversationTitle = (
  people: ReadonlyArray<ConversationTitlePerson>,
  viewerId: string,
  slackPeople?: ReadonlyArray<ConversationTitleSlackPerson>,
): string => {
  const others = people.filter((person) => person.userId !== viewerId);
  const extra = slackPeople ?? [];
  if (others.length === 0 && extra.length === 0) {
    const self = people.find((person) => person.userId === viewerId);
    return `${self?.name ?? ""} (you)`;
  }
  return [...others.map((person) => person.name), ...extra.map((person) => person.name)].join(", ");
};

/** The title of a conversation object carrying `people` and optional `slackPeople`. */
export const conversationTitleOf = (
  conversation: {
    readonly people: ReadonlyArray<ConversationTitlePerson>;
    readonly slackPeople?: ReadonlyArray<ConversationTitleSlackPerson> | undefined;
  },
  viewerId: string,
): string => conversationTitle(conversation.people, viewerId, conversation.slackPeople);

/** Whether everyone else in it left the workspace, so the server takes nothing for it. */
export const isDesertedConversation = (
  {
    people,
    slackPeople = [],
    isNotes,
  }: {
    readonly people: ReadonlyArray<{ readonly userId: string; readonly isInWorkspace: boolean }>;
    readonly slackPeople?: ReadonlyArray<unknown> | undefined;
    readonly isNotes: boolean;
  },
  viewerId: string,
): boolean =>
  !isNotes &&
  slackPeople.length === 0 &&
  people.every(({ userId, isInWorkspace }) => userId === viewerId || !isInWorkspace);

/**
 * The distinct external company names of a conversation's Slack-only
 * participants, joined with ", ", or `null` when none are external with a
 * known company name. Shown muted beside external DM rows and headers.
 */
export const conversationCompanyOf = (
  slackPeople?: ReadonlyArray<ConversationTitleSlackPerson>,
): string | null => {
  if (slackPeople === undefined || slackPeople.length === 0) {
    return null;
  }
  const companies: Array<string> = [];
  for (const person of slackPeople) {
    if (person.external !== true) {
      continue;
    }
    const company = person.company?.trim();
    if (company !== undefined && company !== "" && !companies.includes(company)) {
      companies.push(company);
    }
  }
  return companies.length > 0 ? companies.join(", ") : null;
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
