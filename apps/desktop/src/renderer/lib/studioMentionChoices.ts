import type { StudioChat, StudioProject } from "@zeke/shared";
import { studioChatRootId } from "@zeke/shared/studioState";
import type { StudioLinkTarget } from "@zeke/shared/studioLinks";
import { studioMentionName } from "@zeke/shared/studioMentions";
import { uuidPattern } from "@zeke/shared/uuids";
import { studioThreadTitle } from "./studioProjects.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";

/**
 * What `@` offers in Studio's message box: the person's threads, settled ones
 * too, and projects, by title. Pure. The list of all of them is made when one
 * changes, and a key only looks through it, so thousands stay quick.
 */

export interface StudioMentionChoice {
  readonly target: StudioLinkTarget;
  /** The mention's key where the message box keeps a person's ID (`mentions.ts`). */
  readonly key: string;
  readonly title: string;
  /** What is written after the `@`. */
  readonly name: string;
  /** A thread's project, which tells two of one title apart, or the project itself. */
  readonly project: StudioProject | null;
  readonly isSettled: boolean;
  /** The main thread of its tree; `null` for a project. */
  readonly rootId: string | null;
  readonly changedAt: string;
  readonly searched: string;
}

/** Together no more than the list shows without scrolling. */
const maxThreads = 7;
const maxProjects = 2;

export const studioMentionKey = ({ kind, id }: StudioLinkTarget): string => `${kind}_${id}`;

export const studioMentionTargetOf = (key: string): StudioLinkTarget | undefined => {
  const [, kind, id = ""] = /^(thread|project)_(.+)$/.exec(key) ?? [];
  return (kind === "thread" || kind === "project") && uuidPattern.test(id)
    ? { kind, id }
    : undefined;
};

/** Letters alone, so capitals, accents and vowel marks make no difference. */
const searchable = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();

type ChoiceSource = Pick<StudioStoreState, "chats" | "settledChats" | "projects">;

let latest: {
  readonly source: ChoiceSource;
  readonly choices: ReadonlyArray<StudioMentionChoice>;
  readonly byKey: ReadonlyMap<unknown, StudioMentionChoice>;
} | null = null;

/** Everything that can be named, what changed last at the top. */
export const studioMentionChoicesOf = ({
  chats,
  settledChats,
  projects,
}: ChoiceSource): ReadonlyArray<StudioMentionChoice> => {
  if (
    latest?.source.chats === chats &&
    latest.source.settledChats === settledChats &&
    latest.source.projects === projects
  ) {
    return latest.choices;
  }
  const projectsById = new Map(projects.map((project) => [project.projectId, project]));
  const listed = new Set(chats.map(({ chat }) => chat.chatId));
  const choiceOf = (
    target: StudioLinkTarget,
    title: string,
    rest: Pick<StudioMentionChoice, "project" | "isSettled" | "rootId" | "changedAt">,
  ): StudioMentionChoice => ({
    target,
    key: studioMentionKey(target),
    title,
    name: studioMentionName(title) || "Untitled",
    searched: searchable(title),
    ...rest,
  });
  const threadOf = (chat: StudioChat, isSettled: boolean): StudioMentionChoice =>
    choiceOf({ kind: "thread", id: chat.chatId }, studioThreadTitle(chat), {
      project: projectsById.get(chat.projectId ?? "") ?? null,
      isSettled,
      rootId: studioChatRootId(chat),
      changedAt: chat.updatedAt,
    });
  const choices = [
    ...chats.map(({ chat }) => threadOf(chat, false)),
    ...(settledChats ?? [])
      .filter(({ chatId }) => !listed.has(chatId))
      .map((chat) => threadOf(chat, true)),
    ...projects.map((project) =>
      choiceOf({ kind: "project", id: project.projectId }, project.name, {
        project,
        isSettled: false,
        rootId: null,
        changedAt: project.updatedAt,
      }),
    ),
  ]
    .filter(({ target }) => uuidPattern.test(target.id))
    .toSorted((one, other) =>
      one.changedAt === other.changedAt ? 0 : one.changedAt < other.changedAt ? 1 : -1,
    );
  latest = {
    source: { chats, settledChats, projects },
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
 * `choices` in the order they are offered in, whatever is typed, which is how the
 * menu keeps them: the open thread's tree, the other threads, settled ones, then
 * projects, each by what changed last. Settled threads can be read later than the
 * rest, so they must not take a place somebody is about to press Enter on.
 */
export const orderedStudioMentions = (
  choices: ReadonlyArray<StudioMentionChoice>,
  open: Pick<StudioChat, "chatId" | "rootChatId"> | null,
): ReadonlyArray<StudioMentionChoice> => {
  const rootId = open === null ? null : studioChatRootId(open);
  const places: [
    Array<StudioMentionChoice>,
    Array<StudioMentionChoice>,
    Array<StudioMentionChoice>,
    Array<StudioMentionChoice>,
  ] = [[], [], [], []];
  for (const choice of choices) {
    if (choice.target.id === open?.chatId) continue;
    const isInTree = rootId !== null && choice.rootId === rootId;
    places[choice.target.kind === "project" ? 3 : choice.isSettled ? 2 : isInTree ? 0 : 1].push(
      choice,
    );
  }
  return places.flat();
};

/**
 * The few of `ordered` to offer for what was typed after `@`: titles with a word
 * that starts so, or else those that hold it. Settled threads only for some of
 * their title.
 */
export const offeredStudioMentions = (
  ordered: ReadonlyArray<StudioMentionChoice>,
  typed: string,
): ReadonlyArray<StudioMentionChoice> => {
  const query = searchable(typed);
  const fewOf = (kind: StudioLinkTarget["kind"], most: number) => {
    const found: [Array<StudioMentionChoice>, Array<StudioMentionChoice>] = [[], []];
    for (const choice of ordered) {
      if (choice.target.kind !== kind || (choice.isSettled && query === "")) continue;
      const match = matchOf(choice.searched, query);
      if (match !== null) found[match].push(choice);
      if (found[0].length === most) break;
    }
    return (found[0].length > 0 ? found[0] : found[1]).slice(0, most);
  };
  return [...fewOf("thread", maxThreads), ...fewOf("project", maxProjects)];
};
