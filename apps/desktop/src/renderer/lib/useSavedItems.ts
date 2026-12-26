import type { SavedItemsViewEncoded } from "@zeke/shared";
import { useCallback, useState } from "react";
import type { SavedItemAnswer, SavedItemTarget, SavedItemUpdate } from "../../savedItemsIpc.ts";
import { type MainProcessView, useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** The saved messages of one workspace, as the main process keeps them. */
export type WorkspaceSavedItems = NonNullable<SavedItemsViewEncoded["workspace"]>;
export type SavedItemEntry = WorkspaceSavedItems["items"][number];

export interface SavedItemsController extends MainProcessView<SavedItemsViewEncoded> {
  /** Applies a status or reminder change, keeping the item it answered and any error. */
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
  /** Asks for an item that is not in the list now, for {@link knownItemOf}. */
  readonly lookUpItem: (
    accountId: string,
    workspaceId: string,
    savedItemId: string,
  ) => Promise<void>;
  /**
   * An item as the server last answered it, to a change made here or a look
   * up: how one that left the tab is now, whichever device changed it.
   */
  readonly knownItemOf: (
    accountId: string,
    workspaceId: string,
    savedItemId: string,
  ) => SavedItemEntry | undefined;
  /** The last failed mutation message for the current workspace, or `null`. */
  readonly actionErrorFor: (accountId: string, workspaceId: string) => string | null;
}

const getSavedItems = () => window.zeke.savedItems();
const onSavedItemsChanged = (listener: (view: SavedItemsViewEncoded) => void) =>
  window.zeke.onSavedItemsChanged(listener);

const itemKeyOf = (accountId: string, workspaceId: string, savedItemId: string) =>
  JSON.stringify([accountId, workspaceId, savedItemId]);

/** The one of the two the server changed last. */
export const newerItem = (one: SavedItemEntry, other: SavedItemEntry | undefined) =>
  other !== undefined && Date.parse(other.updatedAt) > Date.parse(one.updatedAt) ? other : one;

/**
 * The saved messages, as the main process keeps them (see
 * `useMainProcessView`). The main process loads them for the active
 * workspace by itself, so the count on Home's Saved shows from any place, and
 * follows the live connection; the window shows them and changes them.
 */
export function useSavedItems(): SavedItemsController {
  const base = useMainProcessView("saved messages", getSavedItems, onSavedItemsChanged);
  const [known, setKnown] = useState<ReadonlyMap<string, SavedItemEntry>>(() => new Map());
  const [actionError, setActionError] = useState<{
    readonly accountId: string;
    readonly workspaceId: string;
    readonly message: string;
  } | null>(null);

  /** Asks the main process for a change, and holds why it failed until the next one. */
  const change = useCallback(
    async <Answer extends SavedItemAnswer>(
      accountId: string,
      workspaceId: string,
      ask: () => Promise<Answer>,
    ) => {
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

  /** Keeps `item` as the server answered it, unless a later answer is held already. */
  const learn = useCallback((accountId: string, workspaceId: string, item: SavedItemEntry) => {
    const key = itemKeyOf(accountId, workspaceId, item.id);
    setKnown((previous) => new Map(previous).set(key, newerItem(item, previous.get(key))));
  }, []);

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
        learn(accountId, workspaceId, answer.item);
      }
      return answer;
    },
    [change, learn],
  );

  const lookUpItem = useCallback(
    async (accountId: string, workspaceId: string, savedItemId: string) => {
      const item = await window.zeke
        .findSavedItem(accountId, workspaceId, savedItemId)
        .catch(() => null);
      if (item !== null) {
        learn(accountId, workspaceId, item);
      }
    },
    [learn],
  );

  const removeItem = useCallback(
    (accountId: string, workspaceId: string, savedItemId: string) =>
      change(accountId, workspaceId, () =>
        window.zeke.deleteSavedItem(accountId, workspaceId, savedItemId),
      ),
    [change],
  );

  const knownItemOf = useCallback(
    (accountId: string, workspaceId: string, savedItemId: string) =>
      known.get(itemKeyOf(accountId, workspaceId, savedItemId)),
    [known],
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
    lookUpItem,
    knownItemOf,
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
