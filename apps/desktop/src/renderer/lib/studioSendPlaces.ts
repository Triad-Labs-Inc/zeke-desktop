import { conversationCompanyOf } from "@zeke/shared/conversationTitles";
import { isConversation, otherOfOneToOne } from "./conversations.ts";
import { matchRank, rowNameOf } from "./quickSwitcher.ts";
import type { ChannelEntry } from "./useChannels.ts";

/** Where the person can send a passage: what the window lists of channels, conversations and people. */

export interface StudioSendChoice {
  readonly key: string;
  readonly kind: "channel" | "dm" | "person";
  /** The channel's or conversation's ID, or the person's. */
  readonly id: string;
  readonly name: string;
  /** At the end of its row: "28 members". */
  readonly detail: string;
  /** Under the chosen one: "28 members will see this." */
  readonly audience: string;
  readonly isPrivate: boolean;
  readonly isExternal: boolean;
  /** Whose avatar it shows; `null` for a channel and a group. */
  readonly userId: string | null;
}

const countOf = (count: number, one: string, many: string) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

const channelChoice = (channel: ChannelEntry, viewerId: string): StudioSendChoice | null => {
  const base = { key: channel.id, id: channel.id, name: rowNameOf(channel, viewerId) };
  if (isConversation(channel)) {
    const { people, slackPeople = [], isNotes, slack } = channel.conversation;
    const isDeserted =
      !isNotes &&
      slackPeople.length === 0 &&
      people.every(({ userId, isInWorkspace }) => userId === viewerId || !isInWorkspace);
    if (isDeserted) return null;
    const count = people.length + slackPeople.length;
    const isExternal = slack?.external === true || slackPeople.some(({ external }) => external);
    const company = conversationCompanyOf(slackPeople) ?? (isExternal ? "another company" : null);
    const withCompany = company === null ? null : `With ${company}`;
    return {
      ...base,
      kind: "dm",
      detail:
        withCompany ??
        (isNotes ? "Your notes" : count > 2 ? countOf(count, "person", "people") : "Direct message"),
      audience: isNotes
        ? "Only you will see this."
        : count > 2
          ? `${base.name} will see this.`
          : `Direct message. Only ${base.name} will see this.`,
      isPrivate: true,
      isExternal,
      userId: isNotes ? viewerId : (otherOfOneToOne(channel, viewerId)?.userId ?? null),
    };
  }
  if (!channel.isInChannel || (channel.archivedAt ?? null) !== null) return null;
  const isExternal = channel.slack?.shared === true;
  const members = countOf(channel.memberCount, "member", "members");
  const inSlack =
    channel.slack === null || channel.slack === undefined || channel.slack.synced === false
      ? ""
      : `, and # ${channel.slack.channelName} in Slack`;
  return {
    ...base,
    kind: "channel",
    detail: members,
    audience: isExternal
      ? `${members} and people at another company will see this.`
      : `${members}${inSlack} will see this.`,
    isPrivate: channel.visibility === "private",
    isExternal,
    userId: null,
  };
};

export interface StudioSendSource {
  readonly viewerId: string;
  readonly channels: ReadonlyArray<ChannelEntry>;
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
}

/** All of them: channels and conversations as the window lists them, then people without one. */
export const studioSendChoices = ({
  viewerId,
  channels,
  people,
}: StudioSendSource): ReadonlyArray<StudioSendChoice> => {
  const choices = channels.flatMap((channel) => channelChoice(channel, viewerId) ?? []);
  // Someone with a direct message is found through it, never twice.
  const known = new Set(choices.map(({ userId }) => userId));
  return [
    ...choices,
    ...people.flatMap(({ userId, name }): ReadonlyArray<StudioSendChoice> =>
      userId === viewerId || known.has(userId)
        ? []
        : [
            {
              key: `person:${userId}`,
              kind: "person",
              id: userId,
              name,
              detail: "Direct message",
              audience: `Direct message. Only ${name} will see this.`,
              isPrivate: true,
              isExternal: false,
              userId,
            },
          ],
    ),
  ];
};

const shownChoices = 8;

/** What the list shows for `query`: the best matches, or while it is empty the recent ones. */
export const offeredSendChoices = (
  choices: ReadonlyArray<StudioSendChoice>,
  query: string,
  recentIds: ReadonlyArray<string>,
): { readonly label: string | null; readonly choices: ReadonlyArray<StudioSendChoice> } => {
  const needle = query.trim().toLowerCase();
  const recency = (id: string) => {
    const at = recentIds.indexOf(id);
    return at === -1 ? recentIds.length : at;
  };
  if (needle === "") {
    const recent = choices
      .filter(({ id }) => recentIds.includes(id))
      .toSorted((a, b) => recency(a.id) - recency(b.id));
    return recent.length > 0
      ? { label: "Recent", choices: recent.slice(0, shownChoices) }
      : { label: null, choices: choices.slice(0, shownChoices) };
  }
  const sigil = needle[0];
  const words = sigil === "#" || sigil === "@" ? needle.slice(1).trim() : needle;
  return {
    label: null,
    choices: choices
      .filter(({ kind }) => (sigil === "#" ? kind === "channel" : sigil !== "@" || kind !== "channel"))
      .map((choice) => ({ choice, rank: matchRank(choice.name, words) }))
      .filter(({ rank }) => rank > 0)
      .toSorted(
        (a, b) =>
          b.rank - a.rank ||
          recency(a.choice.id) - recency(b.choice.id) ||
          a.choice.name.localeCompare(b.choice.name),
      )
      .slice(0, shownChoices)
      .map(({ choice }) => choice),
  };
};
