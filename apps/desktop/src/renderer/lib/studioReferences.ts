import type { StudioChat } from "@zeke/shared";
import type { StudioLinkTarget } from "@zeke/shared/studioLinks";
import { studioThreadTitle } from "./studioProjects.ts";
import { useMissingStudioThread } from "./studioStartedThreads.ts";
import { studioStore, useStudioStore } from "./studioStore.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";
import { openStudioThread } from "./studioThreadOpen.ts";
import { studioThreadForestOf, studioThreadLine } from "./studioThreadTree.ts";

/**
 * Threads and projects named in a conversation: by the person with `@`, by an
 * agent with a link, or by Zeke when an agent read one. A name is drawn only for
 * what the window lists, or Main finds, in this account and workspace, so no text
 * can name anything else, whatever ID it holds.
 */

export interface StudioReference {
  readonly title: string;
  /** The project a thread is in. */
  readonly project: string | null;
  /** What a thread is doing, in a word or two; `null` at rest. */
  readonly state: string | null;
}

const settledChatOf = (s: StudioStoreState, chatId: string): StudioChat | undefined =>
  s.settledChats?.find((chat) => chat.chatId === chatId);

const listedChatOf = (s: StudioStoreState, chatId: string): StudioChat | undefined =>
  studioThreadForestOf(s).byId.get(chatId)?.summary.chat;

const projectNameOf = (s: StudioStoreState, projectId: string | null): string | null =>
  s.projects.find((project) => project.projectId === projectId)?.name ?? null;

/** Today's title of a thread or project, or `undefined` when the window lists none with that ID. */
export const studioReferenceTitle = (
  s: StudioStoreState,
  { kind, id }: StudioLinkTarget,
): string | undefined => {
  if (kind === "project") return projectNameOf(s, id) ?? undefined;
  const chat = listedChatOf(s, id) ?? settledChatOf(s, id);
  return chat === undefined ? undefined : studioThreadTitle(chat);
};

const stateWordsOf = (s: StudioStoreState, chatId: string): string | null => {
  const node = studioThreadForestOf(s).byId.get(chatId);
  if (node === undefined) return settledChatOf(s, chatId) === undefined ? null : "Settled";
  return studioThreadLine(node, "main")?.words ?? null;
};

/** What a link or mention points at as it is now, or `null` while none is known. */
export const useStudioReference = (target: StudioLinkTarget): StudioReference | null => {
  const { kind, id } = target;
  const listedTitle = useStudioStore((s) => studioReferenceTitle(s, target) ?? null);
  const isMissing = kind === "thread" && listedTitle === null;
  const missing = useMissingStudioThread(isMissing ? id : null);
  const found = isMissing && missing.kind === "settled" ? missing : null;
  const project = useStudioStore((s) =>
    kind === "project"
      ? null
      : projectNameOf(s, (listedChatOf(s, id) ?? settledChatOf(s, id) ?? found)?.projectId ?? null),
  );
  const state = useStudioStore((s) => (kind === "project" ? null : stateWordsOf(s, id)));
  const title = listedTitle ?? found?.title ?? null;
  return title === null ? null : { title, project, state: found === null ? state : "Settled" };
};

export const openStudioReference = ({ kind, id }: StudioLinkTarget): void => {
  if (kind === "project") studioStore.getState().actions.openProjectHome(id);
  else openStudioThread(id);
};
