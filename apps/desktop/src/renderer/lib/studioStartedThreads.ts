import type { StudioActivityItem, StudioChat, StudioProjectCodebase } from "@zeke/shared";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import { useEffect } from "react";
import type { StudioChatSummary } from "../../studioIpc.ts";
import { studioThreadTitle } from "./studioProjects.ts";
import { studioStore, useStudioStore } from "./studioStore.ts";
import type { StudioStoreSlice } from "./studioStoreTypes.ts";

/**
 * Which threads a run started, for the card in its place in the conversation.
 *
 * A thread names the run that started it, so the card needs no step and is
 * right after a restart. The step names the thread too, which is all that is
 * left of one that was deleted, and leads to one that was settled.
 */

const noIds: ReadonlyArray<string> = [];

let latest: {
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly byRun: ReadonlyMap<string, ReadonlyArray<string>>;
} | null = null;

const isSameList = (one: ReadonlyArray<string>, other: ReadonlyArray<string>): boolean =>
  one.length === other.length && one.every((id, index) => id === other[index]);

/**
 * The listed threads a run started, the first at the top. Worked out once for
 * each list however many cards ask, and the same array while they stay the
 * same, so a card redraws only when it gets a row or loses one.
 */
export const studioThreadsStartedBy = (
  chats: ReadonlyArray<StudioChatSummary>,
  runId: string,
): ReadonlyArray<string> => {
  if (latest?.chats !== chats) {
    const before = latest?.byRun;
    const started = Map.groupBy(
      chats.map(({ chat }) => chat).filter((chat) => chat.spawnedByRunId !== null),
      (chat) => chat.spawnedByRunId ?? "",
    );
    const byRun = new Map<string, ReadonlyArray<string>>();
    for (const [run, threads] of started) {
      const ids = threads
        .toSorted((one, other) =>
          one.createdAt === other.createdAt
            ? one.chatId.localeCompare(other.chatId)
            : one.createdAt.localeCompare(other.createdAt),
        )
        .map(({ chatId }) => chatId);
      const known = before?.get(run);
      byRun.set(run, known !== undefined && isSameList(known, ids) ? known : ids);
    }
    latest = { chats, byRun };
  }
  return latest.byRun.get(runId) ?? noIds;
};

export interface StudioStartedThread {
  readonly chatId: string;
  /** Its title when it was started; `null` when only the thread itself tells of it. */
  readonly title: string | null;
}

/** A card's rows: what the run's steps say, then any thread no step told of. */
export const studioStartedRows = (
  items: ReadonlyArray<StudioActivityItem>,
  listed: ReadonlyArray<string>,
): ReadonlyArray<StudioStartedThread> => {
  const rows = new Map<string, StudioStartedThread>();
  for (const { startedThread } of items) {
    if (startedThread !== undefined) rows.set(startedThread.chatId, startedThread);
  }
  for (const chatId of listed) {
    if (!rows.has(chatId)) rows.set(chatId, { chatId, title: null });
  }
  return [...rows.values()];
};

/** Where a thread works, for the line under its title; `null` for one with no folder of its own. */
export const studioThreadPlaceWords = (
  chat: Pick<StudioChat, "codebaseId" | "executionMode" | "access">,
  codebases: ReadonlyArray<StudioProjectCodebase>,
): string | null => {
  // A reviewer has none: it reads another thread's.
  if (chat.codebaseId === null || chat.access === "read_only") return null;
  const name = codebases.find(({ codebaseId }) => codebaseId === chat.codebaseId)?.name;
  if (name === undefined) return null;
  const words = {
    worktree: `Own copy of ${name}`,
    main: `Main folder of ${name}`,
    folder: `In ${name}`,
    project_only: null,
  } as const;
  return words[chat.executionMode];
};

/** For which state of the window the settled threads were last read, and are therefore known. */
const settledReadFor = createStore<{ readonly key: string | null }>(() => ({ key: null }));
let readingFor: string | null = null;

/** `null` before the window has its list, when any thread may still turn up in it. */
const settledKeyOf = (s: StudioStoreSlice): string | null =>
  s.snapshotLoaded ? `${s.scopeGeneration}:${s.archivedChatCount}` : null;

const readSettled = async (key: string | null): Promise<void> => {
  if (key === null || readingFor === key || settledReadFor.getState().key === key) return;
  readingFor = key;
  await studioStore.getState().actions.refreshSettled();
  if (readingFor !== key) return;
  readingFor = null;
  if (studioStore.getState().settledChats !== null) settledReadFor.setState({ key });
};

/** What became of a started thread that is not in the list. */
export type StudioMissingThread =
  | { readonly kind: "settled"; readonly title: string }
  | { readonly kind: "deleted" }
  /** The settled threads are being read. */
  | { readonly kind: "unknown" };

const unknown: StudioMissingThread = { kind: "unknown" };
const deleted: StudioMissingThread = { kind: "deleted" };

/** The window lists no settled threads, so they are read once somebody asks after one. */
export const useMissingStudioThread = (chatId: string): StudioMissingThread => {
  const key = useStudioStore(settledKeyOf);
  const settledTitle = useStudioStore((s) => {
    const chat = s.settledChats?.find((entry) => entry.chatId === chatId);
    return chat === undefined ? null : studioThreadTitle(chat);
  });
  const isKnown = useStore(settledReadFor, (state) => key !== null && state.key === key);
  useEffect(() => {
    void readSettled(key);
  }, [key]);
  if (settledTitle !== null) return { kind: "settled", title: settledTitle };
  return isKnown ? deleted : unknown;
};

export const resetStudioStartedThreadsForTests = (): void => {
  settledReadFor.setState({ key: null });
  readingFor = null;
};
