import { useState } from "react";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import type { ConnectionsScope } from "./useConnections.ts";
import { useMounted } from "./useMounted.ts";

/** Has main reach an app once more. `onTried` shows how the connection is then. */
export function useTryAgain({
  scope: { accountId, workspaceId },
  connection: { connectionId, name },
  onTried,
}: {
  scope: ConnectionsScope;
  connection: { readonly connectionId: string; readonly name: string };
  onTried: () => Promise<void>;
}) {
  const [isTrying, setTrying] = useState(false);
  /** Why it did not help. */
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useMounted();
  const tryAgain = async () => {
    setTrying(true);
    setNotice(null);
    const answer = await answerOf(
      window.zeke.tryConnectionAgain(accountId, workspaceId, connectionId),
      noAnswer.unreachable,
    );
    // What could not be read again shows as it was, which is no reason to keep the button busy.
    await onTried().catch(() => undefined);
    // Reached, what offered to try again is gone.
    if (mounted.current) {
      setTrying(false);
      setNotice(
        answer.status === "error"
          ? answer.message
          : answer.status === "done" && answer.value.status === "unreachable"
            ? `${name} still didn’t answer.`
            : null,
      );
    }
  };
  return { isTrying, notice, tryAgain };
}
