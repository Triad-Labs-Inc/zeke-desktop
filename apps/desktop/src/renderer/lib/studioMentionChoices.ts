import type { StudioChat, StudioProject } from "@zeke/shared";
import { studioChatRootId } from "@zeke/shared/studioState";
import { studioLinkKinds, studioLinkOf, type StudioLinkTarget } from "@zeke/shared/studioLinks";
import { studioMentionName } from "@zeke/shared/studioMentions";
import type { StudioPlace, StudioPlaces } from "./studioPlaces.ts";
import { studioThreadTitle } from "./studioProjects.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";

/**
 * What `@` offers in Studio's message box, by title: the person's threads, settled ones
 * too, and projects, and the workspace's Spaces, their documents, channels, direct messages and
 * people (`studioPlaces.ts`). Pure. The list of all of them is made when one
 * changes, and a key only looks through it, so thousands stay quick.
 */

export interface StudioMentionChoice {
  readonly target: StudioLinkTarget;
  /** The mention's key where the message box keeps a person's ID (`mentions.ts`). */
  readonly key: string;
  readonly title: string;
  /** What is written after the `@`. */
  readonly name: string;
  /** What the workspace has there; `null` for a thread or project. */
  readonly place: StudioPlace | null;
  /** A thread's project, which tells two of one title apart, or the project itself. */
  readonly project: StudioProject | null;
  readonly isSettled: boolean;
  /** The main thread of its tree; `null` for anything else. */
  readonly rootId: string | null;
  /** When a thread or project changed; `""` for what the workspace has. */
  readonly changedAt: string;
  readonly searched: string;
}

const most = {
  space: 2,
  doc: 4,
  channel: 3,
  person: 3,
  dm: 3,
  thread: 7,
  project: 2,
  settled: 3,
} as const satisfies Record<StudioLinkTarget["kind"] | "settled", number>;
type Group = keyof typeof most;
/** While something is typed. A person comes right before the direct message with them. */
const typedOrder: ReadonlyArray<Group> = [
  "space",
  "doc",
  "channel",
  "person",
  "dm",
  "thread",
  "project",
  "settled",
];
/** For a bare `@`: what the person was just at, with the rest to be found by typing. */
const bareOrder: ReadonlyArray<Group> = ["thread", "project", "space", "doc", "channel"];
/** How many the list offers at most. */
export const maxStudioMentionsOffered = Object.values(most).reduce((sum, count) => sum + count, 0);

export const studioMentionKey = ({ kind, id }: StudioLinkTarget): string => `${kind}_${id}`;

export const studioMentionTargetOf = (key: string): StudioLinkTarget | undefined => {
  const split = key.indexOf("_");
  const kind = studioLinkKinds.find((each) => each === key.slice(0, split));
  if (kind === undefined) return undefined;
  const target = { kind, id: key.slice(split + 1) };
  return studioLinkOf(target) === undefined ? undefined : target;
};

/** Letters alone, so capitals, accents and vowel marks make no difference. */
const searchable = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();

type ChoiceSource = Pick<StudioStoreState, "chats" | "settledChats" | "projects"> &
  Partial<Pick<StudioPlaces, "places">>;

const noPlaces: ReadonlyArray<StudioPlace> = [];

let latest: {
  readonly source: ChoiceSource;
  readonly choices: ReadonlyArray<StudioMentionChoice>;
  readonly byKey: ReadonlyMap<unknown, StudioMentionChoice>;
} | null = null;

/** Everything that can be named: the workspace's in its own order, then what changed last. */
export const studioMentionChoicesOf = ({
  chats,
  settledChats,
  projects,
  places = noPlaces,
}: ChoiceSource): ReadonlyArray<StudioMentionChoice> => {
  if (
    latest?.source.chats === chats &&
    latest.source.settledChats === settledChats &&
    latest.source.projects === projects &&
    latest.source.places === places
  ) {
    return latest.choices;
  }
  const projectsById = new Map(projects.map((project) => [project.projectId, project]));
  const listed = new Set(chats.map(({ chat }) => chat.chatId));
  const choiceOf = (
    target: StudioLinkTarget,
    title: string,
    rest: Partial<
      Pick<StudioMentionChoice, "place" | "project" | "isSettled" | "rootId" | "changedAt">
    >,
  ): StudioMentionChoice => ({
    target,
    key: studioMentionKey(target),
    title,
    name: studioMentionName(title) || "Untitled",
    searched: searchable(title),
    place: null,
    project: null,
    isSettled: false,
    rootId: null,
    changedAt: "",
    ...rest,
  });
  const threadOf = (chat: StudioChat, isSettled: boolean): StudioMentionChoice =>
    choiceOf({ kind: "thread", id: chat.chatId }, studioThreadTitle(chat), {
      project: projectsById.get(chat.projectId ?? "") ?? null,
      isSettled,
      rootId: studioChatRootId(chat),
      changedAt: chat.updatedAt,
    });
  const own = [
    ...chats.map(({ chat }) => threadOf(chat, false)),
    ...(settledChats ?? [])
      .filter(({ chatId }) => !listed.has(chatId))
      .map((chat) => threadOf(chat, true)),
    ...projects.map((project) =>
      choiceOf({ kind: "project", id: project.projectId }, project.name, {
        project,
        changedAt: project.updatedAt,
      }),
    ),
  ].toSorted((one, other) =>
    one.changedAt === other.changedAt ? 0 : one.changedAt < other.changedAt ? 1 : -1,
  );
  const choices = [
    ...places.map((place) => choiceOf(place.target, place.title, { place })),
    ...own,
  ].filter(({ target }) => studioLinkOf(target) !== undefined);
  latest = {
    source: { chats, settledChats, projects, places },
    choices,
    byKey: new Map(choices.map((choice) => [choice.key, choice])),
  };
  return choices;
};

/** The one with that key, while it is there. */
export const studioMentionChoiceOf = (
  source: ChoiceSource,
  key: unknown,
): StudioMentionChoice | undefined => {
  studioMentionChoicesOf(source);
  return latest?.byKey.get(key);
};

/** How well a title answers the query: from its start or a word's, inside a word, or not at all. */
const matchOf = (searched: string, query: string): 0 | 1 | null => {
  if (query === "" || searched.startsWith(query)) return 0;
  const at = searched.indexOf(query);
  if (at === -1) return null;
  return searched.includes(` ${query}`) || !/[\p{L}\p{N}]/u.test(searched[at - 1] ?? "") ? 0 : 1;
};

/**
 * The few to offer for what was typed after `@`, a few of each kind, each with titles where a
 * word starts so before those that only hold it. Of threads alike in that, the open one's tree
 * goes first; then what changed last. Settled ones, people and direct messages are offered only
 * for some of their title.
 */
export const offeredStudioMentions = (
  choices: ReadonlyArray<StudioMentionChoice>,
  typed: string,
  open: Pick<StudioChat, "chatId" | "rootChatId"> | null,
): ReadonlyArray<StudioMentionChoice> => {
  const query = searchable(typed);
  const order = query === "" ? bareOrder : typedOrder;
  const rootId = open === null ? null : studioChatRootId(open);
  // For each kind: a word's start in the open tree, or elsewhere, then inside a word, the same.
  const found = new Map<Group, ReadonlyArray<Array<StudioMentionChoice>>>(
    order.map((group) => [group, [[], [], [], []]]),
  );
  for (const choice of choices) {
    const groups = found.get(choice.isSettled ? "settled" : choice.target.kind);
    if (groups === undefined || choice.target.id === open?.chatId) continue;
    const match = matchOf(choice.searched, query);
    if (match === null) continue;
    const isInTree = !choice.isSettled && choice.rootId !== null && choice.rootId === rootId;
    groups[match * 2 + (isInTree ? 0 : 1)]?.push(choice);
  }
  return order.flatMap((group) => (found.get(group) ?? []).flat().slice(0, most[group]));
};
