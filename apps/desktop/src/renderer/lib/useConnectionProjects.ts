import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionProject } from "../../localServersIpc.ts";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import { useStudioStore } from "./studioStore.ts";
import type { ConnectionsScope } from "./useConnections.ts";

/** The project the person is in: the one of the open thread, or the one a new thread starts in. */
export const useCurrentProjectId = (): string | null =>
  useStudioStore((s) => {
    const open = s.chats.find(({ chat }) => chat.chatId === s.selectedChatId);
    return s.selectedChatId === null
      ? (s.newChatProjectId ?? s.selectedProjectId)
      : (open?.chat.projectId ?? s.selectedProjectId);
  });

/** The open workspace's projects, as main has them; read again whenever `readAt` is another. */
export function useConnectionProjects(
  { accountId, workspaceId }: ConnectionsScope,
  readAt = 0,
): {
  readonly projects: ReadonlyArray<ConnectionProject> | undefined;
  readonly error: string | null;
  readonly reload: () => void;
} {
  const [projects, setProjects] = useState<ReadonlyArray<ConnectionProject> | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const read = useCallback(() => {
    const turn = ++latest.current;
    void answerOf(
      window.zeke.getConnectionProjects(accountId, workspaceId),
      noAnswer.notLoaded,
    ).then((answer) => {
      if (latest.current !== turn) {
        return;
      }
      if (answer.status === "done") {
        setProjects(answer.value);
        setError(null);
      } else {
        setError("message" in answer ? answer.message : noAnswer.notLoaded);
      }
    });
  }, [accountId, workspaceId]);
  const shownAt = useRef<number | null>(null);
  useEffect(() => {
    if (shownAt.current !== readAt) {
      shownAt.current = readAt;
      read();
    }
  }, [read, readAt]);
  return { projects, error, reload: read };
}
