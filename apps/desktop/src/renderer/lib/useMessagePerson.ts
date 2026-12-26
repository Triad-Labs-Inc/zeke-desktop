import { useEffect, useRef, useState } from "react";
import { sameLocation } from "./navigationHistory.ts";
import { type ChannelsController, knownChannelOf, type WorkspaceChannels } from "./useChannels.ts";
import type { WorkspacePageController } from "./useWorkspacePage.ts";

export interface DmAttempt {
  readonly cancelMark: number;
  readonly startSelectedChannelId: string | null;
  /** Non-null channel ids navigated to strictly after this attempt started, in order. */
  readonly observedChannels: Array<string>;
}

/**
 * Picks the channel to restore (if any) when a DM attempt settles:
 * - Active attempt: `null` unless an external navigation (e.g. a notification click)
 *   moved to another channel strictly after this attempt started, ignoring this DM's
 *   own push and any earlier cancelled DM pushes.
 * - Cancelled attempt: a newer completed DM, else the newest non-cancelled channel
 *   observed after starting, else the channel selected before starting.
 */
export function resolveDmRestoreTarget(
  attempt: DmAttempt,
  cancelled: boolean,
  startedChannelId: string | null,
  cancelledChannelIds: ReadonlySet<string>,
  lastCompletedDm: string | null,
): string | null {
  const movedTo =
    attempt.observedChannels.findLast(
      (id) => id !== startedChannelId && !cancelledChannelIds.has(id),
    ) ?? null;
  if (!cancelled) {
    return movedTo;
  }
  if (lastCompletedDm !== null && lastCompletedDm !== startedChannelId) {
    return lastCompletedDm;
  }
  if (movedTo !== null) {
    return movedTo;
  }
  return attempt.startSelectedChannelId !== startedChannelId
    ? attempt.startSelectedChannelId
    : null;
}

/**
 * Starts a one-to-one conversation from the quick switcher while keeping the
 * modal pending (matching `NewConversationDialog`). Tracks channel moves made
 * strictly after each request starts so cancelled requests and late pushes never
 * override newer navigation (channels, other DMs, or notification clicks).
 */
export function useMessagePerson(
  accountId: string,
  workspaceId: string,
  channels: ChannelsController,
  pages: WorkspacePageController,
  shown: WorkspaceChannels | undefined,
  onDone: () => void,
) {
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef<Array<DmAttempt>>([]);
  const cancelCount = useRef(0);
  const lastCompletedDm = useRef<string | null>(null);
  // Tracks cancelled DM channel ids until no DM attempts remain in flight.
  const cancelledChannelIds = useRef(new Set<string>());
  const latestNav = useRef({
    location: pages.location,
    showChannel: pages.showChannel,
    shown,
    onDone,
  });
  useEffect(() => {
    // Re-armed on mount so React StrictMode's double-effect stays valid.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const previousLocation = latestNav.current.location;
    if (!sameLocation(pages.location, previousLocation)) {
      const nextChannelId = pages.location.channelId;
      if (nextChannelId !== null) {
        for (const attempt of inFlight.current) {
          attempt.observedChannels.push(nextChannelId);
        }
      }
      // Any navigation away from the last completed DM supersedes it as restore target.
      if (nextChannelId !== lastCompletedDm.current) {
        lastCompletedDm.current = null;
      }
    }
    latestNav.current = {
      location: pages.location,
      showChannel: pages.showChannel,
      shown,
      onDone,
    };
  });
  const restoreChannel = (channelId: string, currentShown: WorkspaceChannels | undefined) => {
    const unjoined = knownChannelOf(currentShown, channelId)?.isInChannel === false;
    void channels.act(() =>
      unjoined
        ? window.zeke.viewChannel(accountId, workspaceId, channelId)
        : window.zeke.selectChannel(accountId, workspaceId, channelId),
    );
  };
  const cancel = () => {
    cancelCount.current += 1;
    setPending(false);
  };
  const start = (userId: string) => {
    if (pending) {
      return;
    }
    const attempt: DmAttempt = {
      cancelMark: cancelCount.current,
      startSelectedChannelId:
        latestNav.current.location.channelId ?? latestNav.current.shown?.selectedChannelId ?? null,
      observedChannels: [],
    };
    inFlight.current.push(attempt);
    setPending(true);
    void window.zeke.startConversation(accountId, workspaceId, [userId]).then(
      (next) => {
        inFlight.current = inFlight.current.filter((entry) => entry !== attempt);
        const cancelled = cancelCount.current !== attempt.cancelMark;
        if (!mounted.current) {
          if (inFlight.current.length === 0) {
            cancelledChannelIds.current.clear();
          }
          return;
        }
        const startedChannelId =
          next.notice === null ? (next.workspace?.selectedChannelId ?? null) : null;
        if (cancelled && startedChannelId !== null) {
          cancelledChannelIds.current.add(startedChannelId);
        }
        const restoreId = resolveDmRestoreTarget(
          attempt,
          cancelled,
          startedChannelId,
          cancelledChannelIds.current,
          lastCompletedDm.current,
        );
        const hasActiveAttempt = inFlight.current.some(
          (entry) => cancelCount.current === entry.cancelMark,
        );
        // Clear only after `resolveDmRestoreTarget` has read `cancelledChannelIds`.
        if (inFlight.current.length === 0) {
          cancelledChannelIds.current.clear();
        }
        if (cancelled) {
          if (startedChannelId !== null && !hasActiveAttempt && restoreId !== null) {
            restoreChannel(restoreId, latestNav.current.shown);
          }
          return;
        }
        setPending(false);
        if (restoreId !== null) {
          latestNav.current.onDone();
          // Main process only changed selection if the DM actually started.
          if (startedChannelId !== null) {
            restoreChannel(restoreId, latestNav.current.shown);
          }
          return;
        }
        if (startedChannelId !== null) {
          lastCompletedDm.current = startedChannelId;
        }
        void channels
          .act(() => Promise.resolve(next))
          .then((opened) => {
            if (!mounted.current || cancelCount.current !== attempt.cancelMark) {
              return;
            }
            latestNav.current.onDone();
            if (opened) {
              latestNav.current.showChannel(startedChannelId ?? undefined);
            }
          });
      },
      (error: unknown) => {
        inFlight.current = inFlight.current.filter((entry) => entry !== attempt);
        const cancelled = cancelCount.current !== attempt.cancelMark;
        if (inFlight.current.length === 0) {
          cancelledChannelIds.current.clear();
        }
        if (!mounted.current || cancelled) {
          return;
        }
        setPending(false);
        latestNav.current.onDone();
        void channels.act(() => Promise.reject(error));
      },
    );
  };
  return { pending, start, cancel };
}
