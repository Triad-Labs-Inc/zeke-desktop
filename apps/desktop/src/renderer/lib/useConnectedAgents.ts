import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectedAgentEncoded, ConnectedAgentsEncoded } from "../../connectedAgentsIpc.ts";
import type { Account } from "./useAccounts.ts";

export interface ConnectedAgentsController {
  /** Whose agents these are: the account on screen. */
  readonly accountId: string | undefined;
  /**
   * `off`: the server has connected agents turned off, or is from before
   * them, so Settings shows nothing of them. `unknown` until it answered.
   */
  readonly status: "unknown" | "on" | "off";
  readonly list: ConnectedAgentsEncoded | undefined;
  /** Why the last read failed; the list is then the one before it. */
  readonly error: string | null;
  /** Reads the list again; done once its answer is shown. */
  readonly reload: () => Promise<void>;
  readonly showChanged: (agent: ConnectedAgentEncoded) => void;
  readonly showEnded: (agentId: string) => void;
}

type Shown = Pick<ConnectedAgentsController, "accountId" | "status" | "list" | "error">;

/**
 * The connected agents of the account on screen. Asked once when the
 * account shows, so Settings' list has its row before it opens, and again
 * when its sign-in status changes and each time Settings opens. While the
 * account is being checked no call would be answered, so none is made.
 */
export function useConnectedAgents(
  account: Pick<Account, "id" | "status"> | undefined,
  settingsOpen: boolean,
): ConnectedAgentsController {
  const accountId = account?.id;
  const accountStatus = account?.status;
  const isChecking = accountStatus === "checking";
  const [kept, setKept] = useState<Shown>({
    accountId,
    status: "unknown",
    list: undefined,
    error: null,
  });
  // Another account's agents never show, not for one render.
  const shown = useMemo<Shown>(
    () =>
      kept.accountId === accountId
        ? kept
        : { accountId, status: "unknown", list: undefined, error: null },
    [kept, accountId],
  );
  // Counts reads and changes: a read a newer one overtook is not shown.
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const turn = ++latest.current;
    if (accountId === undefined || isChecking) {
      return;
    }
    const answer = await window.zeke.listConnectedAgents(accountId);
    if (latest.current !== turn) {
      return;
    }
    setKept((current) => {
      const before = current.accountId === accountId ? current : undefined;
      return answer.status === "done"
        ? { accountId, status: "on", list: answer.value, error: null }
        : answer.status === "off"
          ? { accountId, status: "off", list: undefined, error: null }
          : {
              accountId,
              status: before?.status ?? "unknown",
              list: before?.list,
              error: "message" in answer ? answer.message : null,
            };
    });
  }, [accountId, isChecking]);

  useEffect(() => {
    if (accountStatus !== undefined) {
      void reload();
    }
  }, [reload, accountStatus]);
  useEffect(() => {
    if (settingsOpen) {
      void reload();
    }
  }, [reload, settingsOpen]);
  useEffect(
    () => () => {
      latest.current += 1;
    },
    [],
  );

  const change = useCallback(
    (next: (agents: ConnectedAgentsEncoded["agents"]) => ConnectedAgentsEncoded["agents"]) => {
      latest.current += 1;
      setKept((current) =>
        current.accountId !== accountId || current.list === undefined
          ? current
          : { ...current, list: { ...current.list, agents: next(current.list.agents) } },
      );
    },
    [accountId],
  );
  const showChanged = useCallback(
    (agent: ConnectedAgentEncoded) =>
      change((agents) => agents.map((one) => (one.id === agent.id ? agent : one))),
    [change],
  );
  const showEnded = useCallback(
    (agentId: string) => change((agents) => agents.filter((one) => one.id !== agentId)),
    [change],
  );

  return useMemo(
    () => ({ ...shown, reload, showChanged, showEnded }),
    [shown, reload, showChanged, showEnded],
  );
}
