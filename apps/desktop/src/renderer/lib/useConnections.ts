import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectionsOverview } from "../../connectionsIpc.ts";
import { noAnswer } from "./connectionAnswers.ts";

export interface ConnectionsScope {
  readonly accountId: string;
  readonly workspaceId: string;
}

export interface ConnectionsController {
  /** The account and workspace on screen; `null` without one. */
  readonly scope: ConnectionsScope | null;
  /** Only while `on` does anything of connections show, in Settings or in Search. */
  readonly status: "unknown" | "on" | "off";
  readonly overview: ConnectionsOverview | undefined;
  /** When it was read, which "used 4 min ago" counts from. */
  readonly readAt: number;
  /** Why the last read failed; the overview is then the one before it. */
  readonly error: string | null;
  /**
   * Reads them again; done once the answer is shown. Gives the overview that shows then, also if
   * a later read took this one's place, and `undefined` if it could not be read.
   */
  readonly reload: () => Promise<ConnectionsOverview | undefined>;
}

/** The same, for Studio; `null` outside the app shell, which then has no apps. */
export const ConnectionsContext = createContext<ConnectionsController | null>(null);

type Shown = Omit<ConnectionsController, "reload">;

/** Whether this copy of Zeke has connections is the same in every workspace, so `status` stays. */
const nothingYet = (scope: ConnectionsScope | null, status: Shown["status"]): Shown => ({
  scope,
  status,
  overview: undefined,
  readAt: 0,
  error: null,
});

/**
 * The outside apps of the account and workspace on screen. Read once when the
 * workspace shows, so Settings' list has its row before it opens, each time
 * Settings opens, and when main says they changed. Main answers from this
 * computer, without the network.
 */
export function useConnections(
  scope: ConnectionsScope | null,
  settingsOpen: boolean,
): ConnectionsController {
  const accountId = scope?.accountId;
  const workspaceId = scope?.workspaceId;
  const [kept, setKept] = useState<Shown>(() => nothingYet(scope, "unknown"));
  // Another workspace's connections never show, not for one render.
  const shown = useMemo(
    () =>
      kept.scope?.accountId === accountId && kept.scope?.workspaceId === workspaceId
        ? kept
        : nothingYet(scope, kept.status),
    [kept, scope, accountId, workspaceId],
  );
  const latest = useRef(0);
  // Whoever waited for main may still hold the `reload` of a workspace that was left by then.
  const open = useRef<string | null>(null);
  const newest = useRef<Promise<ConnectionsOverview | undefined>>(Promise.resolve(undefined));

  const reload = useCallback(() => {
    if (open.current !== `${accountId} ${workspaceId}`) return Promise.resolve(undefined);
    const turn = ++latest.current;
    const read = async (): Promise<ConnectionsOverview | undefined> => {
      if (accountId === undefined || workspaceId === undefined) {
        return undefined;
      }
      const answer = await window.zeke
        .getConnections(accountId, workspaceId)
        .catch(() => undefined);
      if (latest.current !== turn) {
        return newest.current;
      }
      const asked = { accountId, workspaceId };
      setKept((current) => {
        const before =
          current.scope?.accountId === accountId && current.scope.workspaceId === workspaceId
            ? current
            : nothingYet(asked, current.status);
        // No answer doesn't say whether this copy of Zeke has them.
        if (answer === undefined) return { ...before, error: noAnswer.notLoaded };
        return answer.status === "done"
          ? { scope: asked, status: "on", overview: answer.value, readAt: Date.now(), error: null }
          : answer.status === "off"
            ? nothingYet(asked, "off")
            : // An answer other than `off` comes only from a copy of Zeke that has them.
              {
                ...before,
                status: "on",
                error: "message" in answer ? answer.message : noAnswer.notLoaded,
              };
      });
      return answer?.status === "done" ? answer.value : undefined;
    };
    newest.current = read();
    return newest.current;
  }, [accountId, workspaceId]);

  useEffect(() => {
    open.current = `${accountId} ${workspaceId}`;
    void reload();
    return () => {
      open.current = null;
      latest.current += 1;
      // Not the read that is dropped here, which would wait for itself.
      newest.current = Promise.resolve(undefined);
    };
  }, [reload, accountId, workspaceId]);
  // Another workspace, with Settings open, is read by the effect above alone.
  const wasOpen = useRef(settingsOpen);
  useEffect(() => {
    const opens = settingsOpen && !wasOpen.current;
    wasOpen.current = settingsOpen;
    if (opens) {
      void reload();
    }
  }, [settingsOpen, reload]);

  const isOn = shown.status === "on";
  useEffect(
    () =>
      isOn
        ? window.zeke.onConnectionsNotice((notice) => {
            if (
              notice.kind === "changed" &&
              notice.accountId === accountId &&
              notice.workspaceId === workspaceId
            ) {
              void reload();
            }
          })
        : undefined,
    [isOn, accountId, workspaceId, reload],
  );

  return useMemo(() => ({ ...shown, reload }), [shown, reload]);
}
