import { useCallback, useEffect, useRef, useState } from "react";
import type { NativeConnectionDuplicate, OwnCopiesPlace } from "../../connectionImportsIpc.ts";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import type { ConnectionsScope } from "./useConnections.ts";
import { useMounted } from "./useMounted.ts";

const none: ReadonlyArray<NativeConnectionDuplicate> = [];

/**
 * The connections that an agent also has by itself, where Zeke's rules don't count. Main reads
 * the agents' settings for it, so `place` is `null` while nothing shows the answer. What could
 * not be read shows nothing: this only informs. It is read again with every other `place`, so
 * keep that the same object for as long as the answer is, and whenever `readAt` is another, when
 * the answer before shows until then.
 */
export function useOwnCopies(
  { accountId, workspaceId }: ConnectionsScope,
  place: OwnCopiesPlace | null,
  readAt = 0,
): ReadonlyArray<NativeConnectionDuplicate> {
  const [found, setFound] = useState<{
    readonly accountId: string;
    readonly workspaceId: string;
    readonly place: OwnCopiesPlace;
    readonly copies: ReadonlyArray<NativeConnectionDuplicate>;
  } | null>(null);
  const latest = useRef(0);
  const read = useCallback(() => {
    const turn = ++latest.current;
    if (place === null) {
      return;
    }
    void answerOf(
      window.zeke.findOwnCopies(accountId, workspaceId, place),
      noAnswer.notLoaded,
    ).then((answer) => {
      if (latest.current === turn) {
        const copies = answer.status === "done" ? answer.value : none;
        setFound({ accountId, workspaceId, place, copies });
      }
    });
  }, [accountId, workspaceId, place]);
  const shown = useRef<{ readonly read: () => void; readonly readAt: number } | null>(null);
  useEffect(() => {
    if (shown.current?.read !== read || shown.current.readAt !== readAt) {
      shown.current = { read, readAt };
      read();
    }
  }, [read, readAt]);
  return found !== null &&
    found.place === place &&
    found.accountId === accountId &&
    found.workspaceId === workspaceId
    ? found.copies
    : none;
}

/** "Show me where": the settings file in its folder. `notice` is why it did not show. */
export function useShowSetupFile({ accountId, workspaceId }: ConnectionsScope) {
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useMounted();
  const latest = useRef(0);
  const showFile = useCallback(
    async (file: string) => {
      const turn = ++latest.current;
      setNotice(null);
      const answer = await answerOf(
        window.zeke.showAgentSetup(accountId, workspaceId, file),
        noAnswer.notChosen,
      );
      if (mounted.current && latest.current === turn && "message" in answer) {
        setNotice(answer.message);
      }
    },
    [accountId, workspaceId, mounted],
  );
  return { notice, showFile };
}
