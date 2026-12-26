import type { SavedItemsViewEncoded } from "@zeke/shared";
import { useCallback, useState } from "react";
import type { SavedItemAnswer, SavedItemTarget, SavedItemUpdate } from "../../savedItemsIpc.ts";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The saved messages of one workspace, as the main process keeps them. */
export type WorkspaceSavedItems = NonNullable<SavedItemsViewEncoded["workspace"]>;
export type SavedItemEntry = WorkspaceSavedItems["items"][number];

export interface SavedItemsController extends MainProcessView<SavedItemsViewEncoded> {
  /** Applies a status or reminder change, tracking the last applied update and any error. */
  readonly updateItem: (
    accountId: string,
    workspaceId: string,
    savedItemId: string,
    update: SavedItemUpdate,
  ) => Promise<SavedItemAnswer>;
  /** Removes an item from Saved, tracking any error as a change does. */
  readonly removeItem: (
    accountId: string,
    workspaceId: string,
    savedItemId: string,
  ) => Promise<SavedItemAnswer>;
  /** The last succeeded update for an item that moved out of the visible tab, if any. */
  readonly lastUpdateFor: (
    accountId: string,
    workspaceId: string,
    savedItemId: string | undefined,
  ) => SavedItemUpdate | undefined;
  /** The last failed mutation message for the current workspace, or `null`. */
  readonly actionErrorFor: (accountId: string, workspaceId: string) => string | null;
}

const getSavedItems = () => window.zeke.savedItems();
const onSavedItemsChanged = (listener: (view: SavedItemsViewEncoded) => void) =>
  window.zeke.onSavedItemsChanged(listener);

const itemUpdateKey = (accountId: string, workspaceId: string, savedItemId: string) =>
  JSON.stringify([accountId, workspaceId, savedItemId]);

/** Merges a succeeded {@link SavedItemUpdate} into a previously displayed {@link SavedItemEntry}. */
export function applySavedItemUpdate(
  item: SavedItemEntry,
  update: SavedItemUpdate | undefined,
  nowMs: number = Date.now(),
): SavedItemEntry {
  if (update === undefined) {
    return item;
  }
  const status = update.status ?? item.status;
  const remindAt = update.remindAt !== undefined ? update.remindAt : item.remindAt;
  const isDue =
    status !== "in_progress" || remindAt === null
      ? false
      : update.remindAt !== undefined || update.status === "in_progress"
        ? Date.parse(remindAt) <= nowMs
        : item.isDue;
  return {
    ...item,
    status,
    remindAt,
    isDue,
  };
}

/**
 * The saved messages, as the main process keeps them (see
 * `useMainProcessView`). The main process loads them for the active
 * workspace by itself, so the count on Home's Saved shows from any place, and
 * follows the live connection; the window shows them and changes them.
 */
export function useSavedItems(): SavedItemsController {
  const base = useMainProcessView("saved messages", getSavedItems, onSavedItemsChanged);
  const [updates, setUpdates] = useState<ReadonlyMap<string, SavedItemUpdate>>(() => new Map());
  const [actionError, setActionError] = useState<{
    readonly accountId: string;
    readonly workspaceId: string;
    readonly message: string;
  } | null>(null);

  /** Asks the main process for a change, and holds why it failed until the next one. */
  const change = useCallback(
    async (
      accountId: string,
      workspaceId: string,
      ask: () => Promise<SavedItemAnswer>,
    ): Promise<SavedItemAnswer> => {
      setActionError((current) =>
        current !== null && current.accountId === accountId && current.workspaceId === workspaceId
          ? null
          : current,
      );
      const answer = await ask().catch(() => ({
        ok: false as const,
        message: "Zeke could not change that saved message. Try again in a moment.",
      }));
      if (!answer.ok) {
        setActionError({ accountId, workspaceId, message: answer.message });
      }
      return answer;
    },
    [],
  );

  const updateItem = useCallback(
    async (
      accountId: string,
      workspaceId: string,
      savedItemId: string,
      update: SavedItemUpdate,
    ): Promise<SavedItemAnswer> => {
      const answer = await change(accountId, workspaceId, () =>
        window.zeke.updateSavedItem(accountId, workspaceId, savedItemId, update),
      );
      if (answer.ok) {
        const key = itemUpdateKey(accountId, workspaceId, savedItemId);
        setUpdates((previous) => {
          const next = new Map(previous);
          const prior = next.get(key);
          next.set(key, {
            ...prior,
            ...update,
          });
          return next;
        });
      }
      return answer;
    },
    [change],
  );

  const removeItem = useCallback(
    (accountId: string, workspaceId: string, savedItemId: string) =>
      change(accountId, workspaceId, () =>
        window.zeke.deleteSavedItem(accountId, workspaceId, savedItemId),
      ),
    [change],
  );

  const lastUpdateFor = useCallback(
    (accountId: string, workspaceId: string, savedItemId: string | undefined) =>
      savedItemId === undefined
        ? undefined
        : updates.get(itemUpdateKey(accountId, workspaceId, savedItemId)),
    [updates],
  );

  const actionErrorFor = useCallback(
    (accountId: string, workspaceId: string) =>
      actionError !== null &&
      actionError.accountId === accountId &&
      actionError.workspaceId === workspaceId
        ? actionError.message
        : null,
    [actionError],
  );

  return {
    ...base,
    updateItem,
    removeItem,
    lastUpdateFor,
    actionErrorFor,
  };
}

/**
 * The view's saved items only when they are about `entry`, the workspace
 * on screen: a view the main process has not replaced yet never shows
 * another workspace's items.
 */
export function savedItemsOf(
  view: SavedItemsViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): WorkspaceSavedItems | undefined {
  const shown = view?.workspace ?? undefined;
  return shown !== undefined &&
    entry !== undefined &&
    shown.accountId === entry.accountId &&
    shown.workspaceId === entry.workspace.id
    ? shown
    : undefined;
}

/**
 * Where a saved item opens: its thread, its own for a message of the main
 * list, but a doc's card, which can have none, in the channel's list.
 */
export const savedItemTargetOf = (item: SavedItemEntry): SavedItemTarget => {
  const ownThread = item.parentMessageId === null && item.docShared === null;
  return {
    channelId: item.channelId,
    parentMessageId: ownThread ? item.messageId : item.parentMessageId,
    messageId: ownThread ? null : item.messageId,
  };
};

/** The saved message itself, of where it opens. */
export const savedMessageIdOf = (target: SavedItemTarget) =>
  target.messageId ?? target.parentMessageId;

/** Where a saved message is: "in #launch", or which kind of conversation it is in. */
export function savedPlaceWords(item: SavedItemEntry, viewerId: string): string {
  if (item.channelKind === "channel" && item.channelName !== null) {
    return `in #${item.channelName}`;
  }
  const others =
    item.people.filter((person) => person.userId !== viewerId).length +
    (item.slackPeople?.length ?? 0);
  return others === 0
    ? "in your notes"
    : others === 1
      ? "in a direct message"
      : "in a group conversation";
}
