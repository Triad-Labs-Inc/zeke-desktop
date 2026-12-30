import type { LiveViewEncoded } from "@zeke/shared";
import { useEffect, useState } from "react";
import type { AccountWorkspace } from "./workspaces.ts";

export type WorkspaceLive = NonNullable<LiveViewEncoded["workspace"]>;
export type Presence = NonNullable<WorkspaceLive["presence"]>[number]["presence"];

/**
 * How often the window tells the main process the person used the app, at
 * most. The main process counts them away after five minutes without use,
 * so this is precise enough and costs one call per half minute of use.
 */
export const reportUseIntervalMillis = 30_000;

/**
 * The selected workspace's live connection, as the main process pushes it.
 * Also, for as long as the window is open:
 *
 * - it tells the main process when the person uses the app (a click or a
 *   key press anywhere, at most every `reportUseIntervalMillis`), for the
 *   online and away dots others see;
 * - when the window gets focus, it asks the main process to reconnect at
 *   once anything waiting before its next try;
 * - when the network comes back, it says so, also from a hidden window
 *   (Electron's main process has no event for it, only `net.isOnline()`).
 */
export function useLive(): LiveViewEncoded | undefined {
  const [view, setView] = useState<LiveViewEncoded>();

  useEffect(() => {
    let active = true;
    let pushed = false;
    const stop = window.zeke.onLiveChanged((next) => {
      pushed = true;
      setView(next);
    });
    window.zeke.getLive().then(
      (first) => {
        // A push is always newer than the first answer.
        if (active && !pushed) setView(first);
      },
      (error: unknown) => console.error("Could not get the live view", error),
    );
    return () => {
      active = false;
      stop();
    };
  }, []);

  useEffect(() => {
    let lastReport = Number.NEGATIVE_INFINITY;
    const used = () => {
      const now = Date.now();
      if (now - lastReport < reportUseIntervalMillis) {
        return;
      }
      lastReport = now;
      window.zeke
        .reportLiveUse()
        .catch((error: unknown) => console.error("Could not report the person's use", error));
    };
    const refresh = (reason: "focus" | "network-returned") => {
      window.zeke
        .refreshLive(reason)
        .catch((error: unknown) => console.error("Could not refresh the live view", error));
    };
    const focused = () => refresh("focus");
    const networkReturned = () => refresh("network-returned");
    // Capture, so a handler that stops the event still counts as use.
    document.addEventListener("pointerdown", used, true);
    document.addEventListener("keydown", used, true);
    window.addEventListener("focus", focused);
    window.addEventListener("online", networkReturned);
    return () => {
      document.removeEventListener("pointerdown", used, true);
      document.removeEventListener("keydown", used, true);
      window.removeEventListener("focus", focused);
      window.removeEventListener("online", networkReturned);
    };
  }, []);

  return view;
}

/**
 * The live view, only when it is about `entry`, the workspace on screen: a
 * view the main process has not replaced yet never shows another
 * workspace's dots.
 */
export function liveOf(
  live: LiveViewEncoded | undefined,
  entry: AccountWorkspace,
): WorkspaceLive | undefined {
  const current = live?.workspace;
  return current !== null &&
    current !== undefined &&
    current.accountId === entry.accountId &&
    current.workspaceId === entry.workspace.id
    ? current
    : undefined;
}

const presenceIndexCache = new WeakMap<WorkspaceLive, ReadonlyMap<string, Presence>>();

const presenceIndexOf = (live: WorkspaceLive): ReadonlyMap<string, Presence> => {
  const cached = presenceIndexCache.get(live);
  if (cached !== undefined) {
    return cached;
  }
  const index = new Map<string, Presence>();
  for (const person of live.presence ?? []) {
    index.set(person.userId, person.presence);
  }
  presenceIndexCache.set(live, index);
  return index;
};

/**
 * The dot to show for `userId`: their presence, or `undefined` for no dot.
 * No dot while the connection is down (never a stale one), and none for
 * someone the room did not tell about, unless it tells about everyone (see
 * `othersOffline`). So "Offline" shows only to someone who is not a guest:
 * a guest sees dots only for people who are connected.
 */
export function presenceOf(live: WorkspaceLive | undefined, userId: string): Presence | undefined {
  if (live === undefined || live.presence === null) {
    return undefined;
  }
  const known = presenceIndexOf(live).get(userId);
  if (known !== undefined) {
    return known;
  }
  return live.othersOffline ? "offline" : undefined;
}
