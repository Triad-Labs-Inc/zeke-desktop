import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConnectingStop,
  ConnectingTarget,
  ConnectionEncoded,
  FoundApp,
} from "../../connectionsIpc.ts";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import type { ConnectionsScope } from "./useConnections.ts";

export type ConnectingStage =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "browser" }
  | { readonly kind: "found"; readonly attemptId: string; readonly app: FoundApp }
  | { readonly kind: "connected"; readonly connection: ConnectionEncoded }
  /** `message` when main never got as far as asking the app. */
  | {
      readonly kind: "stopped";
      readonly reason: ConnectingStop;
      readonly message: string | null;
    };

export interface ConnectingController {
  readonly stage: ConnectingStage;
  readonly start: (target: ConnectingTarget) => Promise<void>;
  /** Opens the sign-in page once more; answers why it could not. */
  readonly openAgain: () => Promise<string | null>;
  /** Ends the attempt, if one goes on, and forgets what it found. */
  readonly cancel: () => void;
  /** The attempt is done with, its app added, so there is nothing to cancel. */
  readonly finish: () => void;
}

const idle: ConnectingStage = { kind: "idle" };

/**
 * One sign-in at a time, from starting it to its end. An attempt still open
 * when what shows it goes away is cancelled, so nothing is connected that
 * nobody waits for.
 */
export function useConnecting({ accountId, workspaceId }: ConnectionsScope): ConnectingController {
  const [stage, setStage] = useState<ConnectingStage>(idle);
  const attempt = useRef<string | null>(null);

  useEffect(
    () =>
      window.zeke.onConnectionsNotice((notice) => {
        if (
          notice.kind !== "connecting" ||
          notice.attemptId !== attempt.current ||
          notice.accountId !== accountId ||
          notice.workspaceId !== workspaceId
        ) {
          return;
        }
        const { update, attemptId } = notice;
        switch (update.step) {
          case "browser":
            setStage({ kind: "browser" });
            return;
          case "found":
            setStage({ kind: "found", attemptId, app: update.app });
            return;
          case "connected":
            attempt.current = null;
            setStage({ kind: "connected", connection: update.connection });
            return;
          case "stopped":
            attempt.current = null;
            setStage({ kind: "stopped", reason: update.reason, message: null });
            return;
        }
        update satisfies never;
      }),
    [accountId, workspaceId],
  );

  const drop = useCallback(() => {
    const open = attempt.current;
    attempt.current = null;
    if (open !== null) {
      void window.zeke.cancelConnecting(accountId, workspaceId, open).catch(() => undefined);
    }
  }, [accountId, workspaceId]);
  useEffect(() => drop, [drop]);

  const start = useCallback(
    async (target: ConnectingTarget) => {
      drop();
      const attemptId = crypto.randomUUID();
      attempt.current = attemptId;
      setStage({ kind: "starting" });
      const answer = await answerOf(
        window.zeke.startConnecting(accountId, workspaceId, attemptId, target),
        noAnswer.notStarted,
      );
      if (attempt.current === attemptId && answer.status !== "done") {
        // Without an answer it may have begun all the same.
        drop();
        setStage({
          kind: "stopped",
          reason: "failed",
          message: "message" in answer ? answer.message : null,
        });
      }
    },
    [accountId, workspaceId, drop],
  );

  const openAgain = useCallback(async () => {
    const open = attempt.current;
    if (open === null) {
      return null;
    }
    const answer = await answerOf(
      window.zeke.openConnectingPage(accountId, workspaceId, open),
      noAnswer.notStarted,
    );
    return attempt.current === open && "message" in answer ? answer.message : null;
  }, [accountId, workspaceId]);

  const cancel = useCallback(() => {
    drop();
    setStage(idle);
  }, [drop]);
  const finish = useCallback(() => {
    attempt.current = null;
    setStage(idle);
  }, []);

  return { stage, start, openAgain, cancel, finish };
}
