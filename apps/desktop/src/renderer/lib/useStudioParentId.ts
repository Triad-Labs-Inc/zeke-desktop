import type { StudioChat } from "@zeke/shared";
import { useEffect, useState } from "react";
import { findStudioChat } from "./studioLookups.ts";
import { studioStore, useStudioStore } from "./studioStore.ts";
import type { StudioStoreState } from "./studioStoreTypes.ts";
import { studioThreadForestOf } from "./studioThreadTree.ts";

const knownChat = (state: StudioStoreState, chatId: string): StudioChat | undefined =>
  studioThreadForestOf(state).byId.get(chatId)?.summary.chat ??
  state.chatPages[chatId]?.chat ??
  state.settledChats?.find((settled) => settled.chatId === chatId);

/** The threads above a settled one, its parent first, asking Main for those the window lacks. */
const readThreadsAbove = async (chatId: string): Promise<ReadonlyArray<string>> => {
  const above: Array<string> = [];
  let at = knownChat(studioStore.getState(), chatId);
  while (at !== undefined && at.parentChatId !== null && !above.includes(at.parentChatId)) {
    const { parentChatId, rootChatId } = at;
    above.push(parentChatId);
    at =
      knownChat(studioStore.getState(), parentChatId) ??
      (await findStudioChat(parentChatId))?.data ??
      undefined;
    // Where one can't be read, its main thread is all that is known above it.
    if (at === undefined && rootChatId !== null) above.push(rootChatId);
  }
  return above;
};

/**
 * The thread to go back to from the open one: the one it shows inside in the sidebar and the
 * Threads pane, and where a settled one would, the nearest above it that is listed. That one
 * is in no tree, so for a deep one Main is asked; until it answers there is no way back to show.
 */
export const useStudioParentId = (chatId: string | null): string | null => {
  const place = useStudioStore((s) =>
    chatId === null ? undefined : studioThreadForestOf(s).places.get(chatId),
  );
  const parentId = useStudioStore((s) =>
    chatId === null ? null : (knownChat(s, chatId)?.parentChatId ?? null),
  );
  const isParentListed = useStudioStore(
    (s) => parentId !== null && studioThreadForestOf(s).byId.has(parentId),
  );
  /** Changes when the thread, or the tree it is in, is moved. */
  const where = useStudioStore((s) => {
    const chat = chatId === null ? undefined : knownChat(s, chatId);
    return `${chat?.parentChatId ?? ""}/${chat?.rootChatId ?? ""}`;
  });
  const asks = place === undefined && parentId !== null && !isParentListed ? chatId : null;
  const [read, setRead] = useState<{
    readonly of: string;
    readonly above: ReadonlyArray<string>;
  } | null>(null);
  useEffect(() => {
    if (asks === null) return undefined;
    let isAsking = true;
    void readThreadsAbove(asks).then((above) => {
      if (isAsking) setRead({ of: `${asks} ${where}`, above });
    });
    return () => {
      isAsking = false;
    };
  }, [asks, where]);
  const nearest = useStudioStore((s) =>
    read !== null && read.of === `${chatId} ${where}`
      ? (read.above.find((id) => studioThreadForestOf(s).byId.has(id)) ?? null)
      : null,
  );
  if (place !== undefined) return place.parentId;
  return isParentListed ? parentId : nearest;
};
