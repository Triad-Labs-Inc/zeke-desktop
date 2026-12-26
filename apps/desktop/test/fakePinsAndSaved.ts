import type { SavedItemsViewEncoded } from "@zeke/shared";
import type { PinAnswer, PinsAnswer, PinsChange, PinsZekeApi } from "../src/pinsIpc.ts";
import type { SavedItemAnswer, SavedItemsZekeApi } from "../src/savedItemsIpc.ts";
import { savedItem, type SavedItemEncoded } from "./savedItemFixtures.ts";

/**
 * Pins' and saved messages' part of the fake `window.zeke` (`stubZeke`):
 * each call records itself in `pinCalls` or `savedCalls`; `pinsAnswer`
 * answers a read of a channel's pins (none by default), `pinAnswer` a pin
 * or unpin, `savedAnswer` a change (a taken one answers the item changed),
 * `findSavedItem` a look up; `pushSavedItems` and `pushPinsChanged`
 * act as the main process sending news.
 */

export const emptySavedItems: SavedItemsViewEncoded = { _tag: "SavedItemsView", workspace: null };

export interface CallRecord {
  readonly name: string;
  readonly args: ReadonlyArray<unknown>;
}

export interface FakePinsAndSavedOptions {
  readonly pinsAnswer?: (channelId: string) => PinsAnswer;
  readonly pinAnswer?: PinAnswer;
  readonly savedItems?: SavedItemsViewEncoded;
  readonly savedAnswer?: SavedItemAnswer;
  readonly findSavedItem?: (savedItemId: string) => SavedItemEncoded | undefined;
  readonly answerSavedItems?: Partial<Record<string, SavedItemsViewEncoded>>;
}

const noPins = (): PinsAnswer => ({
  status: "loaded",
  list: { _tag: "PinnedMessagesList", items: [], totalCount: 0, nextCursor: null },
});

export function fakePinsAndSavedApi(options: FakePinsAndSavedOptions) {
  const pinCalls: Array<CallRecord> = [];
  const savedCalls: Array<CallRecord> = [];
  const pinsListeners = new Set<(change: PinsChange) => void>();
  const savedListeners = new Set<(view: SavedItemsViewEncoded) => void>();
  let currentSaved = options.savedItems ?? emptySavedItems;
  const pinAnswer = options.pinAnswer ?? { ok: true, pinnedCount: 1 };
  const savedAnswer = options.savedAnswer ?? { ok: true };
  const view = (name: string, ...args: ReadonlyArray<unknown>) => {
    savedCalls.push({ name, args });
    currentSaved = options.answerSavedItems?.[name] ?? currentSaved;
    return Promise.resolve(currentSaved);
  };
  const change = (name: string, ...args: ReadonlyArray<unknown>) => {
    savedCalls.push({ name, args });
    return Promise.resolve(savedAnswer);
  };
  const pinsApi: PinsZekeApi = {
    listChannelPins: (...args) => {
      pinCalls.push({ name: "listChannelPins", args });
      return Promise.resolve((options.pinsAnswer ?? noPins)(args[2]));
    },
    pinMessage: (...args) => {
      pinCalls.push({ name: "pinMessage", args });
      return Promise.resolve(pinAnswer);
    },
    unpinMessage: (...args) => {
      pinCalls.push({ name: "unpinMessage", args });
      return Promise.resolve(pinAnswer);
    },
    onPinsChanged: (listener) => {
      pinsListeners.add(listener);
      return () => {
        pinsListeners.delete(listener);
      };
    },
  };
  const savedApi: SavedItemsZekeApi = {
    savedItems: () => Promise.resolve(currentSaved),
    refreshSavedItems: (...args) => view("refreshSavedItems", ...args),
    setSavedItemsStatus: (...args) => view("setSavedItemsStatus", ...args),
    setSavedItemsRemindersOnly: (...args) => view("setSavedItemsRemindersOnly", ...args),
    loadMoreSavedItems: (...args) => view("loadMoreSavedItems", ...args),
    saveMessage: (...args) => change("saveMessage", ...args),
    unsaveMessage: (...args) => change("unsaveMessage", ...args),
    updateSavedItem: async (...args) => {
      const answer = await change("updateSavedItem", ...args);
      if (!answer.ok) return answer;
      const [, , id, update] = args;
      const held = currentSaved.workspace?.items.find((item) => item.id === id);
      const updatedAt = new Date().toISOString();
      const item = { ...(held ?? savedItem(id, "m", "c")), ...update, updatedAt };
      return { ok: true, item: { ...item, isDue: item.isDue && update.status === undefined } };
    },
    findSavedItem: (...args) => {
      savedCalls.push({ name: "findSavedItem", args });
      return Promise.resolve(options.findSavedItem?.(args[2]) ?? null);
    },
    deleteSavedItem: (...args) => change("deleteSavedItem", ...args),
    openSavedItem: (...args) => {
      savedCalls.push({ name: "openSavedItem", args });
      return Promise.resolve();
    },
    onSavedItemsChanged: (listener) => {
      savedListeners.add(listener);
      return () => {
        savedListeners.delete(listener);
      };
    },
  };
  return {
    api: { ...pinsApi, ...savedApi },
    pinCalls,
    savedCalls,
    pushSavedItems: (next: SavedItemsViewEncoded) => {
      currentSaved = next;
      for (const listener of savedListeners) listener(next);
    },
    pushPinsChanged: (next: PinsChange) => {
      for (const listener of pinsListeners) listener(next);
    },
  };
}
