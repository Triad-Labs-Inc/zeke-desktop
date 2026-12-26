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

/** The first two are what the list shows without scrolling. */
const most = { threads: 7, projects: 2, settled: 3 } as const;
/** How many the list offers at most. */
export const maxStudioMentionsOffered = most.threads + most.projects + most.settled;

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
 * The few to offer for what was typed after `@`: threads, then projects, then
 * settled threads, each with titles where a word starts so before those that only
 * hold it. Of threads alike in that, the open one's tree goes first; then what
 * changed last. Settled ones are offered only for some of their title.
 */
export const offeredStudioMentions = (
  choices: ReadonlyArray<StudioMentionChoice>,
  typed: string,
  open: Pick<StudioChat, "chatId" | "rootChatId"> | null,
): ReadonlyArray<StudioMentionChoice> => {
  const query = searchable(typed);
  const rootId = open === null ? null : studioChatRootId(open);
  type Places = [Array<StudioMentionChoice>, Array<StudioMentionChoice>];
  const inTree: Places = [[], []];
  const others: Places = [[], []];
  const projects: Places = [[], []];
  const settled: Places = [[], []];
  for (const choice of choices) {
    const match = matchOf(choice.searched, query);
    if (match === null || choice.target.id === open?.chatId) continue;
    if (choice.isSettled && query === "") continue;
    const places =
      choice.target.kind === "project"
        ? projects
        : choice.isSettled
          ? settled
          : choice.rootId === rootId
            ? inTree
            : others;
    places[match].push(choice);
  }
  return [
    ...[inTree[0], others[0], inTree[1], others[1]].flat().slice(0, most.threads),
    ...projects.flat().slice(0, most.projects),
    ...settled.flat().slice(0, most.settled),
  ];
};
