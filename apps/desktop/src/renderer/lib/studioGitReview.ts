import type { StudioChat } from "@zeke/shared";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { useEffect, useRef } from "react";
import { studioStore, useStudioStore } from "./studioStore.ts";
import type { StudioStoreSlice } from "./studioStoreTypes.ts";

/**
 * Which threads show the diff and PR loop, and when their changes are read
 * again. Only a thread working in an attached Git checkout (Main folder or
 * its own worktree) has any of it; a project-only or plain-folder thread
 * shows no Git chrome at all and never asks Main to run Git.
 */

const chatOf = (s: StudioStoreSlice, chatId: string): StudioChat | undefined =>
  s.chatPages[chatId]?.chat ?? s.chats.find((entry) => entry.chat.chatId === chatId)?.chat;

/** Whether `chat` works in a Git checkout Studio can read changes from. */
export const isGitBackedChat = (s: StudioStoreSlice, chat: StudioChat | undefined): boolean => {
  if (
    chat === undefined ||
    chat.codebaseId === null ||
    (chat.executionMode !== "worktree" && chat.executionMode !== "main")
  ) {
    return false;
  }
  const codebase = s.codebases.find((entry) => entry.codebaseId === chat.codebaseId);
  // A worktree thread has its checkout only once its first message made one.
  return (
    codebase?.isGitRepo === true && (chat.executionMode === "main" || chat.worktreeBranch !== null)
  );
};

/** The open thread's id when it is Git-backed, else `null`. */
export const selectGitBackedChatId = (s: StudioStoreSlice): string | null => {
  if (s.activeView !== "chats" || s.selectedChatId === null) {
    return null;
  }
  return isGitBackedChat(s, chatOf(s, s.selectedChatId)) ? s.selectedChatId : null;
};

/** The thread's last read changes, only while it is Git-backed and has some to show. */
export const changedSummaryOf = (
  s: StudioStoreSlice,
  chatId: string | null,
): StudioChatDiffSummary | null => {
  if (chatId === null || !isGitBackedChat(s, chatOf(s, chatId))) {
    return null;
  }
  const summary = s.diffSummaries[chatId];
  return summary !== undefined && summary.hasGitRepo && summary.files.length > 0 ? summary : null;
};

/** `1 changed file`, `3 changed files`, with `+` when the list was cut short. */
export const changedFilesLabel = (summary: StudioChatDiffSummary): string => {
  const count = summary.files.length;
  return `${count}${summary.truncated ? "+" : ""} changed ${count === 1 && !summary.truncated ? "file" : "files"}`;
};

const focusRefreshDelayMillis = 600;
const focusRefreshMinGapMillis = 4_000;

/**
 * Reads the open Git-backed thread's changes again: when it is opened, when
 * its task finishes (completed, failed, or stopped), and when the window
 * comes back into focus (debounced, and not more often than every few
 * seconds), so Git is never asked in a loop.
 */
export function useStudioDiffAutoRefresh(): void {
  const chatId = useStudioStore(selectGitBackedChatId);
  const targetKey = useStudioStore((s) => {
    const id = selectGitBackedChatId(s);
    if (id === null) {
      return null;
    }
    const chat = chatOf(s, id);
    return chat === undefined
      ? null
      : `${id}\0${chat.codebaseId ?? ""}\0${chat.executionMode}\0${chat.worktreeBranch ?? ""}`;
  });
  const working = useStudioStore((s) => {
    if (s.selectedChatId === null) {
      return false;
    }
    const page = s.chatPages[s.selectedChatId];
    return page?.runs.some((run) => !isTerminalRunStatus(run.status)) === true;
  });
  const lastReadRef = useRef(0);
  const wasWorkingRef = useRef(working);

  useEffect(() => {
    if (chatId === null || targetKey === null) {
      return;
    }
    lastReadRef.current = Date.now();
    void studioStore.getState().actions.refreshDiffSummary(chatId);
    void studioStore.getState().actions.refreshTurnSnapshots(chatId);
  }, [chatId, targetKey]);

  useEffect(() => {
    const finished = wasWorkingRef.current && !working;
    wasWorkingRef.current = working;
    if (finished && chatId !== null) {
      lastReadRef.current = Date.now();
      void studioStore.getState().actions.refreshDiffSummary(chatId);
      // Main answers once the finished turn's closing snapshot is taken.
      void studioStore.getState().actions.refreshTurnSnapshots(chatId);
    }
  }, [working, chatId]);

  useEffect(() => {
    if (chatId === null) {
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onFocus = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        if (Date.now() - lastReadRef.current < focusRefreshMinGapMillis) {
          return;
        }
        lastReadRef.current = Date.now();
        void studioStore.getState().actions.refreshDiffSummary(chatId);
      }, focusRefreshDelayMillis);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [chatId]);
}
