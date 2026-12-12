import type { DocRole } from "@zeke/shared";
import type { DocDetailsEncoded, DocShareSlackPerson } from "../../docsIpc.ts";

/**
 * The share menu's words and lists, plain and pure: the role words, the
 * page bar's audience line, and the picker's one mixed list of people,
 * channels and people only on Slack (board A10).
 */

/** The roles, highest first, as the menus list them. */
export const shareRoles: ReadonlyArray<DocRole> = ["edit", "comment", "view"];

export const roleWords: Readonly<Record<DocRole, string>> = {
  edit: "Can edit",
  comment: "Can comment",
  view: "Can view",
};

type Entry = DocDetailsEncoded["entries"][number];

/** An entry as the menu and the audience line name it: a channel with its `#`. */
export const entryName = (entry: Entry) =>
  entry.kind === "channel" ? `#${entry.name}` : entry.name;

/** The entry's target, as the share calls take it. */
export const entryTarget = (entry: Entry) =>
  entry.kind === "channel"
    ? ({ kind: "channel", channelId: entry.channelId } as const)
    : ({ kind: "user", userId: entry.userId } as const);

/** A stable key for an entry, a person or a channel: the same for each the same target. */
export const entryKey = (
  target:
    | { readonly kind: "channel"; readonly channelId: string }
    | { readonly kind: "user"; readonly userId: string },
) => (target.kind === "channel" ? `channel ${target.channelId}` : `user ${target.userId}`);

/**
 * Who has the doc besides its owner, in a few words: "Only you can see
 * this" for none, "Priya", "Priya and #launch", "Priya, #launch and
 * Jonah", "Priya, #launch and 2 others". With a public link the link
 * comes last: "Anyone with the link" alone, else "Priya, #launch and a
 * public link" (board A3), "Priya, #launch, 2 others and a public link".
 */
export function audienceSummary(entries: ReadonlyArray<Entry>, hasPublicLink: boolean): string {
  const names = entries.map(entryName);
  const [first, second, third] = names;
  if (hasPublicLink) {
    if (first === undefined) {
      return "Anyone with the link";
    }
    const named = names.length <= 3 ? names : [first, second, `${names.length - 2} others`];
    return `${named.join(", ")} and a public link`;
  }
  if (first === undefined) {
    return "Only you can see this";
  }
  if (second === undefined) {
    return first;
  }
  if (third === undefined) {
    return `${first} and ${second}`;
  }
  if (names.length === 3) {
    return `${first}, ${second} and ${third}`;
  }
  return `${first}, ${second} and ${names.length - 2} others`;
}

/** A row of the picker. Someone only on Slack is shown but never picked. */
export type ShareCandidate =
  | { readonly kind: "user"; readonly userId: string; readonly name: string }
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly name: string;
      readonly visibility: "public" | "private";
      readonly memberCount: number;
    }
  | { readonly kind: "slack"; readonly id: string; readonly name: string };

export const candidateKey = (candidate: ShareCandidate) =>
  candidate.kind === "slack" ? `slack ${candidate.id}` : entryKey(candidate);

/** How many rows the picker shows at most. */
const shareCandidatesShown = 8;

/** A person the picker can offer. */
export interface SharePerson {
  readonly userId: string;
  readonly name: string;
  readonly isYou: boolean;
  readonly accessEnded: boolean;
}

/** A channel the picker can offer: a conversation (`conversation` set) never is. */
export interface ShareChannel {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly memberCount: number;
  readonly isInChannel: boolean;
  readonly conversation: unknown;
}

/** What the picker can offer: the workspace's people and the person's channels. */
export interface DocShareSources {
  readonly people: ReadonlyArray<SharePerson>;
  readonly channels: ReadonlyArray<ShareChannel>;
}

const matches = (name: string, query: string) => name.toLowerCase().includes(query);

/**
 * The picker's rows for `query`: active people other than the viewer, the
 * named channels the viewer is in, then people only on Slack, each
 * matching the query and not on the doc's list already, people and
 * channels mixed by name. The viewer's notes space is a conversation, so
 * it is never offered.
 */
export function shareCandidates(
  input: DocShareSources & {
    readonly query: string;
    readonly slackPeople: ReadonlyArray<DocShareSlackPerson>;
    readonly entries: ReadonlyArray<Entry>;
  },
): ReadonlyArray<ShareCandidate> {
  const query = input.query.trim().toLowerCase();
  const taken = new Set(input.entries.map(entryKey));
  const people: Array<ShareCandidate> = input.people.flatMap((person) =>
    person.isYou ||
    person.accessEnded ||
    taken.has(entryKey({ kind: "user", userId: person.userId })) ||
    !matches(person.name, query)
      ? []
      : [{ kind: "user", userId: person.userId, name: person.name }],
  );
  const channels: Array<ShareCandidate> = input.channels.flatMap((channel) =>
    channel.conversation !== null ||
    !channel.isInChannel ||
    taken.has(entryKey({ kind: "channel", channelId: channel.id })) ||
    !matches(channel.name, query)
      ? []
      : [
          {
            kind: "channel",
            channelId: channel.id,
            name: channel.name,
            visibility: channel.visibility,
            memberCount: channel.memberCount,
          },
        ],
  );
  // The main process asks for them by name, matched to no member.
  const slack: Array<ShareCandidate> =
    query === ""
      ? []
      : input.slackPeople.flatMap((person) =>
          matches(person.name, query) ? [{ kind: "slack", id: person.id, name: person.name }] : [],
        );
  const byName = (first: ShareCandidate, second: ShareCandidate) =>
    first.name.localeCompare(second.name);
  return [...[...people, ...channels].toSorted(byName), ...slack].slice(0, shareCandidatesShown);
}
