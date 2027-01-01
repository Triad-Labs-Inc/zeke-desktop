import { createContext, useCallback, useMemo, useState } from "react";
import { withHiddenShown } from "./shownText.ts";

export interface LateRefusal {
  /** What to show above whatever page is open now. */
  readonly notice: string | null;
  /** A change to `app` was refused once what shows it was left. */
  readonly say: (app: string, message: string) => void;
  /** The person is back where they see how the apps are. */
  readonly clear: () => void;
}

/** The same, for Studio, which connects apps too; `null` outside the app shell. */
export const LateRefusalContext = createContext<LateRefusal | null>(null);

/**
 * Why a change to a connected app was not kept, for a person who has left its page by then. Each
 * account has its own, which waits while another account is on screen.
 */
export function useLateRefusal(accountId: string | undefined): LateRefusal {
  const [notices, setNotices] = useState<ReadonlyMap<string, string>>(new Map());
  const say = useCallback(
    (app: string, message: string) => {
      if (accountId !== undefined) {
        const notice = `Your change to ${withHiddenShown(app)} wasn’t kept. ${message}`;
        setNotices((current) => new Map(current).set(accountId, notice));
      }
    },
    [accountId],
  );
  const clear = useCallback(
    () =>
      setNotices((current) =>
        accountId !== undefined && current.has(accountId)
          ? new Map([...current].filter(([id]) => id !== accountId))
          : current,
      ),
    [accountId],
  );
  const notice = accountId === undefined ? null : (notices.get(accountId) ?? null);
  return useMemo(() => ({ notice, say, clear }), [notice, say, clear]);
}
