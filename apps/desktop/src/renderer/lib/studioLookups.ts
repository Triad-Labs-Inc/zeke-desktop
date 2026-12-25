import type { StudioChat, StudioScope } from "@zeke/shared";
import { useEffect, useMemo, useState } from "react";
import type { StudioAnswer } from "../../studioIpc.ts";
import { studioStore, useStudioStore } from "./studioStore.ts";

/**
 * Questions to Main about one thread. The window's lists of settled threads
 * and of files hold only the newest, so what is missing from one says nothing.
 */

/** `null` when it could not be read, or another workspace is open by now. */
const ask = async <T>(
  read: (scope: StudioScope) => Promise<StudioAnswer<T>>,
): Promise<{ readonly data: T } | null> => {
  const { scope, scopeGeneration } = studioStore.getState();
  if (scope === null) return null;
  const answer = await read(scope).catch(() => null);
  const isCurrent = studioStore.getState().scopeGeneration === scopeGeneration;
  return answer?.ok === true && isCurrent ? { data: answer.data } : null;
};

/** A thread, settled or not; `data` is `null` once it is deleted. */
export const findStudioChat = (
  chatId: string,
): Promise<{ readonly data: StudioChat | null } | null> =>
  ask((scope) => window.zeke.findStudioChat(chatId, scope));

/** How many files a thread made; `null` asks for none. */
export const useStudioFileCount = (chatId: string | null): number => {
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const listed = useMemo(
    () =>
      chatId === null
        ? 0
        : libraryFiles.filter((file) => file.sourceChatId === chatId && file.deletedAt === null)
            .length,
    [libraryFiles, chatId],
  );
  /** All of them, and how many of those were listed then. */
  const [counted, setCounted] = useState({ all: 0, listed: 0 });
  useEffect(() => {
    if (chatId === null) return undefined;
    let isAsking = true;
    void ask((expectedScope) =>
      window.zeke.listStudioLibraryFiles({ sourceChatId: chatId, expectedScope }),
    ).then((answer) => {
      if (isAsking && answer !== null) setCounted({ all: answer.data.length, listed });
    });
    return () => {
      isAsking = false;
    };
  }, [chatId, listed]);
  return chatId === null ? 0 : Math.max(listed, counted.all + listed - counted.listed);
};
