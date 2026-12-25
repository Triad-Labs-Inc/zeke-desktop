import type { StudioActivityItem, StudioChat, StudioProjectCodebase } from "@zeke/shared";
import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { StudioChatSummary } from "../../studioIpc.ts";
import { findStudioChat } from "./studioLookups.ts";
import { studioThreadTitle } from "./studioProjects.ts";
import { useStudioStore } from "./studioStore.ts";
import type { StudioStoreSlice } from "./studioStoreTypes.ts";

/**
 * Which threads a run started, for the card in its place in the conversation.
 *
 * A thread names the run that started it, so the card needs no step and is
 * right after a restart. The step names the thread too, which is all that is
 * left of one that was deleted. A settled one is in no list: the page names
 * those, and one that is settled while the window looks keeps its row.
 */

const noIds: ReadonlyArray<string> = [];

let latest: {
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly byRun: ReadonlyMap<string, ReadonlyArray<string>>;
} | null = null;

/**
 * The threads a run started that are or were listed, the first at the top.
 * Worked out once for each list however many cards ask, and the same array
 * while they stay the same, so a card redraws only when it gets a row.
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
    const byRun = new Map(before);
    for (const [run, threads] of started) {
      const ids = threads
        .toSorted((one, other) =>
          one.createdAt === other.createdAt
            ? one.chatId.localeCompare(other.chatId)
            : one.createdAt.localeCompare(other.createdAt),
        )
        .map(({ chatId }) => chatId);
      const known = before?.get(run) ?? noIds;
      const added = ids.filter((id) => !known.includes(id));
      if (added.length > 0) byRun.set(run, [...known, ...added]);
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
  settled: ReadonlyArray<string>,
  listed: ReadonlyArray<string>,
): ReadonlyArray<StudioStartedThread> => {
  const rows = new Map<string, StudioStartedThread>();
  for (const { startedThread } of items) {
    if (startedThread !== undefined) rows.set(startedThread.chatId, startedThread);
  }
  for (const chatId of [...settled, ...listed]) {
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

/** What became of a thread that is not in the list. */
export type StudioMissingThread =
  | { readonly kind: "settled"; readonly title: string; readonly projectId: string | null }
  | { readonly kind: "deleted" }
  /** Main has not said yet. */
  | { readonly kind: "unknown" };

const unknown: StudioMissingThread = { kind: "unknown" };
const deleted: StudioMissingThread = { kind: "deleted" };

/**
 * What Main last said, so that a card which comes back says it at once. By account and
 * workspace too: a link can hold the ID of a thread in another one.
 */
const lastFound = createStore<ReadonlyMap<string, StudioMissingThread>>(() => new Map());

const placeOf = ({ scope }: StudioStoreSlice, chatId: string | null): string =>
  chatId === null || scope === null ? "" : `${scope.accountId}/${scope.workspaceId}/${chatId}`;

/** `null` before the window has its list, when any thread may still turn up in it. */
const settledKeyOf = (s: StudioStoreSlice): string | null =>
  s.snapshotLoaded ? `${s.scopeGeneration}:${s.archivedChatCount}` : null;

const retryDelays: ReadonlyArray<number> = [1_000, 5_000, 30_000];

/**
 * Asks Main about this one thread, and again when the number of settled ones
 * changes. The window's own list of those holds only the newest, so a thread
 * that is not in it may still be there. `null` asks for none.
 */
export const useMissingStudioThread = (chatId: string | null): StudioMissingThread => {
  const key = useStudioStore(settledKeyOf);
  const place = useStudioStore((s) => placeOf(s, chatId));
  const found = useStore(lastFound, (all) => all.get(place) ?? unknown);
  useEffect(() => {
    if (chatId === null || key === null) return undefined;
    if (lastFound.getState().get(place) === deleted) return undefined;
    let isAsking = true;
    const ask = async () => {
      // Without an answer nothing is known. One that is not settled is on its way into the list.
      for (const delay of [0, ...retryDelays]) {
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        if (!isAsking) return;
        const answer = await findStudioChat(chatId);
        if (!isAsking) return;
        if (answer === null || answer.data?.status === "active") continue;
        const now: StudioMissingThread =
          answer.data === null
            ? deleted
            : {
                kind: "settled",
                title: studioThreadTitle(answer.data),
                projectId: answer.data.projectId,
              };
        lastFound.setState((all) => new Map(all).set(place, now), true);
        return;
      }
    };
    void ask();
    return () => {
      isAsking = false;
    };
  }, [chatId, place, key]);
  return found;
};

export const resetStudioStartedThreadsForTests = (): void => {
  lastFound.setState(new Map(), true);
  latest = null;
};
