import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalServerDetails } from "../../localServersIpc.ts";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import type { ConnectionsScope } from "./useConnections.ts";
import { useMounted } from "./useMounted.ts";

export interface LocalServerDetailsController {
  readonly details: LocalServerDetails | undefined;
  readonly error: string | null;
  readonly reload: () => Promise<void>;
}

/** How one tool on this computer is, read again whenever `readAt` is another. */
export function useLocalServerDetails(
  { accountId, workspaceId }: ConnectionsScope,
  /** `null` where there is nothing to ask, as for an app on the web. Then there are no details. */
  connectionId: string | null,
  readAt: number,
): LocalServerDetailsController {
  const [details, setDetails] = useState<LocalServerDetails | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [shownId, setShownId] = useState(connectionId);
  if (shownId !== connectionId) {
    setShownId(connectionId);
    setDetails(undefined);
    setError(null);
  }
  const asked = useRef<{ readonly connectionId: string | null; readonly readAt: number } | null>(
    null,
  );
  const latest = useRef(0);
  const reading = useRef<Promise<void> | null>(null);
  const mounted = useMounted();
  /** Done once the newest answer is shown, be it that of a later reading. */
  const reload = useCallback(async () => {
    // Someone may still hold the one from before another was asked for.
    if (asked.current?.connectionId !== connectionId) {
      return;
    }
    const turn = ++latest.current;
    if (connectionId === null) {
      reading.current = null;
      return;
    }
    const read = async (): Promise<void> => {
      const answer = await answerOf(
        window.zeke.readLocalServer(accountId, workspaceId, connectionId),
        noAnswer.notLoaded,
      );
      if (!mounted.current) {
        return;
      }
      if (latest.current !== turn) {
        await reading.current;
        return;
      }
      if (answer.status === "done") {
        setDetails(answer.value);
        setError(null);
      } else if ("message" in answer) {
        setError(answer.message);
      }
    };
    reading.current = read();
    await reading.current;
  }, [accountId, workspaceId, connectionId, mounted]);
  useEffect(() => {
    if (asked.current?.connectionId !== connectionId || asked.current.readAt !== readAt) {
      asked.current = { connectionId, readAt };
      void reload();
    }
  }, [reload, connectionId, readAt]);
  return { details, error, reload };
}
