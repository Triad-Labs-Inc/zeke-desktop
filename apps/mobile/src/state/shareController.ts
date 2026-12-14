import type { PickedFile } from "../lib/fileModel.ts";
import {
  composeSharedText,
  type IncomingShareFile,
  type IncomingSharePayload,
  sharePayloadSignature,
} from "../lib/shareModel.ts";

/**
 * Holds an incoming share from another app while the person chooses a channel
 * or DM (`/share`), and then hands it off once to that destination's channel
 * screen (`/channel/[channelId]`). Plain TypeScript with no React Native
 * import so every transition and workspace-isolation rule runs in Vitest.
 *
 * Workspace isolation: a handoff is bound to `(accountId, workspaceId,
 * channelId)`. Switching account or workspace before the channel consumes it
 * discards the handoff and removes its temporary cached files.
 */

export interface PreparedShareFiles {
  readonly files: ReadonlyArray<PickedFile>;
  /** Local cached copies created by `prepareFiles` that must be cleaned up if never sent. */
  readonly copiedUris: ReadonlyArray<string>;
}

export interface SharePlatform {
  readonly prepareFiles: (
    files: ReadonlyArray<IncomingShareFile>,
    batchId: string,
  ) => Promise<PreparedShareFiles>;
  readonly cleanupFiles: (uris: ReadonlyArray<string>, batchId?: string) => void;
  /**
   * Stops protecting `uris` from workspace-switch cache wipes once ownership
   * has transferred to the channel's upload controller.
   */
  readonly releaseProtection?: (uris: ReadonlyArray<string>) => void;
  readonly newBatchId: () => string;
}

export interface PendingIncomingShare {
  readonly id: number;
  readonly batchId: string;
  readonly text: string;
  readonly webUrl: string | null;
  readonly title: string | null;
  readonly files: ReadonlyArray<PickedFile>;
  readonly copiedUris: ReadonlyArray<string>;
  readonly preparing: boolean;
  readonly problem: string | null;
}

export interface ShareTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
}

export interface PendingChannelShare extends ShareTarget {
  readonly id: number;
  readonly batchId: string;
  readonly text: string;
  readonly files: ReadonlyArray<PickedFile>;
  readonly copiedUris: ReadonlyArray<string>;
}

export interface ConsumedChannelShare {
  readonly id: number;
  readonly text: string;
  readonly files: ReadonlyArray<PickedFile>;
}

export interface ShareSnapshot {
  readonly incoming: PendingIncomingShare | null;
  readonly handoff: PendingChannelShare | null;
}

export interface ShareController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ShareSnapshot;
  /**
   * Records a share from the native layer. Identical consecutive payloads while
   * already handled are ignored so re-renders or foregrounding never re-open `/share`.
   */
  readonly receive: (payload: IncomingSharePayload, onClearNative: () => void) => Promise<void>;
  /** Records a native share error (when nothing else is pending) so `/share` can explain it. */
  readonly receiveError: (problem: string, onClearNative: () => void) => void;
  /** Notes that the native share intent is now empty so an identical later share can be accepted. */
  readonly noteNativeCleared: () => void;
  /** Dismisses the waiting share, deletes its cached copies, and clears the native intent. */
  readonly cancel: () => void;
  /**
   * Moves the waiting share into a channel-scoped handoff and clears the native
   * intent so `/channel/[channelId]` consumes it once.
   */
  readonly deliverToChannel: (target: ShareTarget) => boolean;
  /**
   * Atomically takes the handoff for `target` when `accountId`, `workspaceId`,
   * and `channelId` all match. Ownership of the copied files passes to the
   * channel's upload controller.
   */
  readonly consumeForChannel: (target: ShareTarget) => ConsumedChannelShare | null;
  /**
   * Discards a waiting handoff for `target` and deletes its cached copies
   * (e.g. if the channel became read-only before the handoff was applied).
   */
  readonly discardForChannel: (target: ShareTarget) => boolean;
  /**
   * Drops any unconsumed channel handoff that belonged to another account or
   * workspace and cleans up its cached files.
   */
  readonly syncContext: (accountId: string | null, workspaceId: string | null) => void;
  /** Drops everything and cleans up cached copies (for unmount / sign-out). */
  readonly resetAll: () => void;
}

const emptySnapshot: ShareSnapshot = { incoming: null, handoff: null };

export const createShareController = (platform: SharePlatform): ShareController => {
  let snapshot: ShareSnapshot = emptySnapshot;
  let nextId = 0;
  let activeGeneration = 0;
  let lastHandledSignature: string | null = null;
  let previousAccountId: string | null = null;
  let clearNative: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const emit = (next: ShareSnapshot) => {
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const invokeClearNative = () => {
    const clear = clearNative;
    clearNative = null;
    try {
      clear?.();
    } catch {
      // Best-effort native cleanup.
    }
  };

  const cleanupIncoming = (incoming: PendingIncomingShare | null) => {
    if (incoming !== null) {
      platform.cleanupFiles(incoming.copiedUris, incoming.batchId);
    }
  };

  const cleanupHandoff = (handoff: PendingChannelShare | null) => {
    if (handoff !== null) {
      platform.cleanupFiles(handoff.copiedUris, handoff.batchId);
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot: () => snapshot,

    receive: async (payload, onClearNative) => {
      const text = composeSharedText(payload);
      const rawFiles = payload.files ?? [];
      if (text === "" && rawFiles.length === 0) {
        return;
      }
      const signature = sharePayloadSignature(payload);
      if (signature === lastHandledSignature) {
        return;
      }
      lastHandledSignature = signature;
      clearNative = onClearNative;

      activeGeneration += 1;
      const generation = activeGeneration;
      nextId += 1;
      const id = nextId;
      const batchId = platform.newBatchId();
      const webUrl = payload.webUrl?.trim() || null;
      const title = payload.title?.trim() || null;

      cleanupIncoming(snapshot.incoming);

      const initial: PendingIncomingShare = {
        id,
        batchId,
        text,
        webUrl,
        title,
        files: [],
        copiedUris: [],
        preparing: rawFiles.length > 0,
        problem: null,
      };
      emit({ ...snapshot, incoming: initial });

      if (rawFiles.length === 0) {
        return;
      }

      try {
        const prepared = await platform.prepareFiles(rawFiles, batchId);
        if (generation !== activeGeneration || snapshot.incoming?.id !== id) {
          // Replaced or canceled while copying: remove the stale batch immediately.
          platform.cleanupFiles(prepared.copiedUris, batchId);
          return;
        }
        emit({
          ...snapshot,
          incoming: {
            ...initial,
            files: prepared.files,
            copiedUris: prepared.copiedUris,
            preparing: false,
            problem:
              prepared.files.length === 0 && text === ""
                ? "Zeke couldn't read the shared file. Try sharing it again."
                : null,
          },
        });
      } catch {
        if (generation !== activeGeneration || snapshot.incoming?.id !== id) {
          return;
        }
        platform.cleanupFiles([], batchId);
        emit({
          ...snapshot,
          incoming: {
            ...initial,
            preparing: false,
            problem: "Zeke couldn't read the shared files. Try sharing them again.",
          },
        });
      }
    },

    receiveError: (problem, onClearNative) => {
      const cleaned = problem.trim();
      if (cleaned === "" || snapshot.incoming !== null) {
        return;
      }
      clearNative = onClearNative;
      activeGeneration += 1;
      nextId += 1;
      emit({
        ...snapshot,
        incoming: {
          id: nextId,
          batchId: platform.newBatchId(),
          text: "",
          webUrl: null,
          title: null,
          files: [],
          copiedUris: [],
          preparing: false,
          problem: "Zeke couldn't read what was shared. Try again.",
        },
      });
    },

    noteNativeCleared: () => {
      if (snapshot.incoming === null) {
        lastHandledSignature = null;
      }
    },

    cancel: () => {
      activeGeneration += 1;
      cleanupIncoming(snapshot.incoming);
      invokeClearNative();
      if (snapshot.incoming !== null) {
        emit({ ...snapshot, incoming: null });
      }
    },

    deliverToChannel: (target) => {
      const current = snapshot.incoming;
      if (current === null || current.preparing) {
        return false;
      }
      if (current.text === "" && current.files.length === 0) {
        return false;
      }
      activeGeneration += 1;
      cleanupHandoff(snapshot.handoff);
      invokeClearNative();
      const handoff: PendingChannelShare = {
        id: current.id,
        batchId: current.batchId,
        accountId: target.accountId,
        workspaceId: target.workspaceId,
        channelId: target.channelId,
        text: current.text,
        files: current.files,
        copiedUris: current.copiedUris,
      };
      emit({ incoming: null, handoff });
      return true;
    },

    consumeForChannel: (target) => {
      const current = snapshot.handoff;
      if (
        current === null ||
        current.accountId !== target.accountId ||
        current.workspaceId !== target.workspaceId ||
        current.channelId !== target.channelId
      ) {
        return null;
      }
      platform.releaseProtection?.(current.copiedUris);
      emit({ ...snapshot, handoff: null });
      return {
        id: current.id,
        text: current.text,
        files: current.files,
      };
    },

    discardForChannel: (target) => {
      const current = snapshot.handoff;
      if (
        current === null ||
        current.accountId !== target.accountId ||
        current.workspaceId !== target.workspaceId ||
        current.channelId !== target.channelId
      ) {
        return false;
      }
      cleanupHandoff(current);
      emit({ ...snapshot, handoff: null });
      return true;
    },

    syncContext: (accountId, workspaceId) => {
      const signedOutFromAccount = previousAccountId !== null && accountId === null;
      previousAccountId = accountId;

      const currentHandoff = snapshot.handoff;
      const dropHandoff =
        currentHandoff !== null &&
        (accountId === null ||
          workspaceId === null ||
          currentHandoff.accountId !== accountId ||
          currentHandoff.workspaceId !== workspaceId);

      const currentIncoming = snapshot.incoming;
      const dropIncoming = signedOutFromAccount && currentIncoming !== null;

      if (!dropHandoff && !dropIncoming) {
        return;
      }
      if (dropHandoff) {
        cleanupHandoff(currentHandoff);
      }
      if (dropIncoming) {
        activeGeneration += 1;
        lastHandledSignature = null;
        cleanupIncoming(currentIncoming);
        invokeClearNative();
      }
      emit({
        incoming: dropIncoming ? null : snapshot.incoming,
        handoff: dropHandoff ? null : snapshot.handoff,
      });
    },

    resetAll: () => {
      activeGeneration += 1;
      lastHandledSignature = null;
      previousAccountId = null;
      cleanupIncoming(snapshot.incoming);
      cleanupHandoff(snapshot.handoff);
      invokeClearNative();
      if (snapshot.incoming !== null || snapshot.handoff !== null) {
        emit(emptySnapshot);
      }
    },
  };
};
