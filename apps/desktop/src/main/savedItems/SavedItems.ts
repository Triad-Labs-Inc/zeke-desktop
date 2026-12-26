import {
  MessageNotFound,
  NotSignedIn,
  type SavedItem,
  SavedItemNotFound,
  type SavedItemsList,
  type SavedItemsView,
  type SavedItemStatus,
  type UpdateSavedItemRequest,
} from "@zeke/shared";
import { savedItemsMaxLimit } from "@zeke/shared/savedItemRules";
import { Context, type DateTime, Duration, Effect, Layer, Predicate, Result } from "effect";
import type { SavedItemAnswer } from "../../savedItemsIpc.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { Accounts } from "../accounts/Accounts.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { Inbox } from "../inbox/Inbox.ts";
import { Live } from "../live/Live.ts";
import { Messages } from "../messages/Messages.ts";
import { makePagingTask, openMessageOnScreen } from "../messages/openMessageOnScreen.ts";
import { Notifications } from "../notifications/Notifications.ts";
import { ServerApi } from "../ServerApi.ts";
import type { WorkspaceCallFailure } from "../serverApi/types.ts";
import { makeSelectedWorkspaceList } from "../workspaceLists/selectedWorkspaceList.ts";
import {
  isSavedItemsOf,
  noticeChangesSavedItems,
  savedItemsFor,
  savedItemsPageSizes,
  type SavedItemsState,
  type StartedSavedItemsLoad,
  withDueCount,
  withFirstPage,
  withItemAnswered,
  withItemRemoved,
  withMorePage,
  withRemindersOnly,
  withStatus,
} from "./savedItemsLists.ts";

/**
 * The person's saved messages in the selected workspace, kept
 * live, saving and unsaving messages, changing saved items, and showing a
 * reminder's notification. The rules of the list are in
 * `savedItemsLists.ts`; this file holds it, loads it and acts.
 *
 * - It holds and loads the list as `selectedWorkspaceList.ts` does for
 *   every list of the selected workspace, so the count on Home's Saved
 *   shows from any place.
 * - Every live notice of the workspace held that may change the list
 *   (`noticeChangesSavedItems`), and every catch-up, reads the first page
 *   again a moment later; the `dueCount` of a `SavedItemsChanged` shows at
 *   once.
 * - A `SavedItemsChanged` that says a reminder fired (`remindedItemId`), in
 *   any workspace of any account, reads that workspace's due reminders
 *   and hands the item to `Notifications`, which shows it unless the
 *   person paused notifications.
 * - Saving or unsaving a message shows on its row at once once the server
 *   took it (`Messages.markSaved`); a change of a saved item takes its new
 *   place in the list from the server's answer, and one that ends its
 *   reminder takes it out of the Inbox. A refusal answers one calm
 *   sentence for the window to show.
 *
 * Nothing here logs an id, a name or a text: fixed sentences, with at
 * most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class SavedItemsListener extends Context.Service<
  SavedItemsListener,
  { changed(view: SavedItemsView): Effect.Effect<void> }
>()("@zeke/desktop/SavedItemsListener") {}

/** What people read when something here goes wrong. No ids, codes or jargon. */
export const savedItemsNotices = {
  notLoaded: "Zeke could not load your saved messages.",
  notLoadedMore: "Zeke could not load more saved messages. Try again in a moment.",
  signedOut: "Sign in again to save messages.",
  notSaved: "Zeke could not save that message. Try again in a moment.",
  notUnsaved: "Zeke could not remove that from Saved. Try again in a moment.",
  notChanged: "Zeke could not change that saved message. Try again in a moment.",
  gone: "That message is no longer here.",
  itemGone: "That saved message is no longer in your list.",
  notOpened: "Zeke could not open that. It may be in a channel you cannot see now.",
} as const;

/** How long a notice's reload waits, so a burst of notices reads the list once. */
export const savedItemsReloadDelay = Duration.millis(400);

/** The list as the window gets it. */
const viewOf = (current: SavedItemsState | undefined): SavedItemsView => ({
  _tag: "SavedItemsView",
  workspace:
    current === undefined
      ? null
      : {
          accountId: current.accountId,
          workspaceId: current.workspaceId,
          status: current.query.status,
          remindersOnly: current.query.remindersOnly,
          items: current.items,
          counts: current.counts,
          hasMore: current.hasMore,
          reloading: current.loadingFirst,
          loadingMore: current.loadingMore,
          loadStatus: current.status,
          error: current.error,
        },
});

/** Where an item opens: its thread's parent (`null` for the main list) and its message. */
export interface SavedItemPlace {
  readonly parentMessageId: string | null;
  readonly messageId: string | null;
}

/** What a change of an item answers: the item as the server has it now, or why not. */
export type SavedItemChanged =
  | { readonly ok: true; readonly item: SavedItem }
  | { readonly ok: false; readonly message: string };

const failed = (message: string) => ({ ok: false, message }) as const;
const done: SavedItemAnswer = { ok: true };

const makeSavedItems = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const channels = yield* Channels;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const notifications = yield* Notifications;
  const live = yield* Live;
  const inbox = yield* Inbox;
  const listener = yield* SavedItemsListener;
  const scope = yield* Effect.scope;
  const paging = yield* makePagingTask;

  const list = yield* makeSelectedWorkspaceList({
    name: "the saved messages",
    listFor: savedItemsFor,
    sizes: savedItemsPageSizes,
    fetch: (token, started: StartedSavedItemsLoad) =>
      server.listSavedItems(token, started.workspaceId, {
        status: started.query.status,
        remindersOnly: started.query.remindersOnly,
        limit: started.limit,
        cursor: started.before,
      }),
    withFirstPage,
    withMorePage,
    notices: savedItemsNotices,
    reloadDelay: savedItemsReloadDelay,
    publish: (current) => listener.changed(viewOf(current)),
  });

  const tokenOf = (accountId: string) =>
    Effect.map(
      accounts.signedInSessions,
      (sessions) => sessions.find((session) => session.accountId === accountId)?.token,
    );

  /** Logs `sentence` with the failure's name, and asks `Accounts` to check the account on a 401. */
  const callFailed = (sentence: string, failure: Parameters<typeof describeFailure>[0]) =>
    Effect.gen(function* () {
      yield* Effect.logWarning(`${sentence}: ${describeFailure(failure)}`);
      if (failure instanceof NotSignedIn) {
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      }
    });

  /** Reads the list again a moment from now, if it is the workspace held. */
  const reloadIfHeld = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (isSavedItemsOf(yield* list.current, accountId, workspaceId)) {
        yield* list.reloadSoon(accountId, workspaceId);
      }
    });

  /** Takes the reminder of `item`, as the server answered it, out of the Inbox unless it still stands there. */
  const settleReminder = (accountId: string, workspaceId: string, item: SavedItem) =>
    item.status === "in_progress" && item.remindedAt !== null
      ? Effect.void
      : inbox.reminderSettled(accountId, workspaceId, { savedItemId: item.id });

  const saveMessage = (
    key: ChannelKey,
    messageId: string,
    remindAt: DateTime.Utc | null | undefined,
  ) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(key.accountId);
      if (token === undefined) {
        return failed(savedItemsNotices.signedOut);
      }
      const answer = yield* server
        .saveMessage(token, key.workspaceId, key.channelId, messageId, remindAt)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* callFailed("Saving a message failed", answer.failure);
        const message =
          answer.failure instanceof MessageNotFound
            ? savedItemsNotices.gone
            : answer.failure instanceof NotSignedIn
              ? savedItemsNotices.signedOut
              : savedItemsNotices.notSaved;
        yield* messages.showNotice(message);
        return failed(message);
      }
      yield* messages.markSaved(key, messageId, true, answer.success.sequence);
      yield* list.updateFor(key.accountId, key.workspaceId, (current) =>
        withItemAnswered(current, answer.success),
      );
      yield* reloadIfHeld(key.accountId, key.workspaceId);
      yield* settleReminder(key.accountId, key.workspaceId, answer.success);
      return done;
    });

  const unsaveMessage = (key: ChannelKey, messageId: string) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(key.accountId);
      if (token === undefined) {
        return failed(savedItemsNotices.signedOut);
      }
      const answer = yield* server
        .unsaveMessage(token, key.workspaceId, key.channelId, messageId)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* callFailed("Unsaving a message failed", answer.failure);
        // Gone, it is not saved either.
        if (!(answer.failure instanceof MessageNotFound)) {
          const message =
            answer.failure instanceof NotSignedIn
              ? savedItemsNotices.signedOut
              : savedItemsNotices.notUnsaved;
          yield* messages.showNotice(message);
          return failed(message);
        }
      }
      const currentBefore = yield* list.current;
      const heldBefore = isSavedItemsOf(currentBefore, key.accountId, key.workspaceId)
        ? currentBefore.items.find((each) => each.messageId === messageId)
        : undefined;
      yield* messages.markSaved(key, messageId, false, heldBefore?.sequence);
      yield* list.updateFor(key.accountId, key.workspaceId, (current) => {
        const item = current.items.find((each) => each.messageId === messageId);
        return item === undefined ? current : withItemRemoved(current, item.id);
      });
      yield* reloadIfHeld(key.accountId, key.workspaceId);
      yield* inbox.reminderSettled(key.accountId, key.workspaceId, { messageId });
      return done;
    });

  const updateItem = (
    accountId: string,
    workspaceId: string,
    savedItemId: string,
    change: UpdateSavedItemRequest,
  ) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        return failed(savedItemsNotices.signedOut);
      }
      const answer = yield* server
        .updateSavedItem(token, workspaceId, savedItemId, change)
        .pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* callFailed("Changing a saved message failed", answer.failure);
        if (answer.failure instanceof SavedItemNotFound) {
          yield* list.updateFor(accountId, workspaceId, (current) =>
            withItemRemoved(current, savedItemId),
          );
          yield* reloadIfHeld(accountId, workspaceId);
          yield* inbox.reminderSettled(accountId, workspaceId, { savedItemId });
          return failed(savedItemsNotices.itemGone);
        }
        return failed(
          answer.failure instanceof NotSignedIn
            ? savedItemsNotices.signedOut
            : savedItemsNotices.notChanged,
        );
      }
      yield* list.updateFor(accountId, workspaceId, (current) =>
        withItemAnswered(current, answer.success),
      );
      yield* reloadIfHeld(accountId, workspaceId);
      yield* settleReminder(accountId, workspaceId, answer.success);
      return { ok: true, item: answer.success } as const;
    });

  const findItem = (accountId: string, workspaceId: string, savedItemId: string) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        return undefined;
      }
      // The server reads no single item. One just changed is on its tab's
      // first page, except in progress, where all with a reminder come first.
      for (const status of ["completed", "archived", "in_progress"] as const) {
        let cursor: string | null = null;
        do {
          const answer: Result.Result<SavedItemsList, WorkspaceCallFailure> = yield* server
            .listSavedItems(token, workspaceId, {
              status,
              remindersOnly: false,
              limit: savedItemsMaxLimit,
              ...(cursor === null ? {} : { cursor }),
            })
            .pipe(Effect.result);
          if (Result.isFailure(answer)) {
            yield* callFailed("Looking a saved message up failed", answer.failure);
            return undefined;
          }
          const { items, nextCursor }: SavedItemsList = answer.success;
          const item = items.find((each) => each.id === savedItemId);
          if (item !== undefined) {
            return item;
          }
          cursor =
            status === "in_progress" && (items.at(-1)?.remindAt ?? null) !== null
              ? nextCursor
              : null;
        } while (cursor !== null);
      }
      return undefined;
    });

  const deleteItem = (accountId: string, workspaceId: string, savedItemId: string) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        return failed(savedItemsNotices.signedOut);
      }
      const currentBefore = yield* list.current;
      const held = isSavedItemsOf(currentBefore, accountId, workspaceId)
        ? currentBefore.items.find((each) => each.id === savedItemId)
        : undefined;
      const answer = yield* server
        .deleteSavedItem(token, workspaceId, savedItemId)
        .pipe(Effect.result);
      if (Result.isFailure(answer) && !(answer.failure instanceof SavedItemNotFound)) {
        yield* callFailed("Removing a saved message failed", answer.failure);
        return failed(
          answer.failure instanceof NotSignedIn
            ? savedItemsNotices.signedOut
            : savedItemsNotices.notUnsaved,
        );
      }
      if (held !== undefined) {
        yield* messages.markSaved(
          { accountId, workspaceId, channelId: held.channelId },
          held.messageId,
          false,
          held.sequence,
        );
      }
      yield* list.updateFor(accountId, workspaceId, (current) =>
        withItemRemoved(current, savedItemId),
      );
      yield* reloadIfHeld(accountId, workspaceId);
      yield* inbox.reminderSettled(accountId, workspaceId, { savedItemId });
      return done;
    });

  const openItem = (key: ChannelKey, place: SavedItemPlace) =>
    Effect.gen(function* () {
      if (!(yield* list.holdsOrLog(key.accountId, key.workspaceId))) {
        return;
      }
      const isLatest = yield* list.latestPick(key.accountId, key.workspaceId);
      yield* openMessageOnScreen(channels, messages, {
        key,
        place,
        isLatest,
        paging,
        notice: savedItemsNotices.notOpened,
        what: "A saved message",
      });
    });

  /**
   * A reminder of `accountId`'s in `workspaceId` fired: follow due-reminder
   * pages (ordered earliest `remind_at` first) until the named item is found,
   * stopping once no more due items remain, and hand it to `Notifications`.
   */
  const reminderFired = (accountId: string, workspaceId: string, savedItemId: string) =>
    Effect.gen(function* () {
      const token = yield* tokenOf(accountId);
      if (token === undefined) {
        return;
      }
      const seenCursors = new Set<string>();
      const searchPage = (cursor: string | undefined): Effect.Effect<void> =>
        Effect.gen(function* () {
          const answer = yield* server
            .listSavedItems(token, workspaceId, {
              status: "in_progress",
              remindersOnly: true,
              limit: savedItemsMaxLimit,
              ...(cursor === undefined ? {} : { cursor }),
            })
            .pipe(Effect.result);
          if (Result.isFailure(answer)) {
            yield* callFailed("Reading a reminder for a notification failed", answer.failure);
            return;
          }
          const { items, nextCursor } = answer.success;
          const item = items.find((each) => each.id === savedItemId);
          if (item !== undefined) {
            if (item.isDue) {
              yield* notifications.savedReminder(accountId, workspaceId, item);
            }
            return;
          }
          const last = items.at(-1);
          if (
            nextCursor === null ||
            last === undefined ||
            !last.isDue ||
            seenCursors.has(nextCursor)
          ) {
            return;
          }
          seenCursors.add(nextCursor);
          yield* searchPage(nextCursor);
        });
      yield* searchPage(undefined);
    });

  yield* list.start((heard, held) =>
    Effect.gen(function* () {
      const { notice } = heard;
      if (!noticeChangesSavedItems(held, notice)) {
        return;
      }
      const savedChanged =
        notice !== "caught-up" && Predicate.isTagged(notice, "SavedItemsChanged");
      if (savedChanged) {
        const { dueCount } = notice;
        yield* list.updateFor(held.accountId, held.workspaceId, (current) =>
          withDueCount(current, dueCount),
        );
      }
      yield* list.reloadSoon(heard.accountId, heard.workspaceId);
      if (savedChanged || notice === "caught-up") {
        // Keep bookmark flags on loaded messages in sync with changes from other devices.
        yield* Effect.forkIn(
          messages.refreshSavedOnScreen(heard.accountId, heard.workspaceId),
          scope,
        );
      }
    }),
  );

  // Reminders of every workspace notify, not only the one held.
  yield* live.followNotices((heard) => {
    const notice = heard.notice;
    if (
      notice === "caught-up" ||
      !Predicate.isTagged(notice, "SavedItemsChanged") ||
      notice.remindedItemId === null
    ) {
      return Effect.void;
    }
    return Effect.forkIn(
      reminderFired(heard.accountId, heard.workspaceId, notice.remindedItemId),
      scope,
    ).pipe(Effect.asVoid);
  });

  return SavedItems.of({
    view: Effect.map(list.current, viewOf),
    refresh: list.refresh,
    setStatus: (accountId, workspaceId, status) =>
      list.restartWith(accountId, workspaceId, (current) => withStatus(current, status)),
    setRemindersOnly: (accountId, workspaceId, remindersOnly) =>
      list.restartWith(accountId, workspaceId, (current) =>
        withRemindersOnly(current, remindersOnly),
      ),
    loadMore: list.loadMore,
    saveMessage,
    unsaveMessage,
    updateItem,
    findItem,
    deleteItem,
    openItem,
  });
});

export class SavedItems extends Context.Service<
  SavedItems,
  {
    /** The selected workspace's saved messages, as the window gets them. */
    readonly view: Effect.Effect<SavedItemsView>;
    /** Reads the list of the workspace on screen again, now (Try again). */
    refresh(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** A tab: the list starts over on it. */
    setStatus(accountId: string, workspaceId: string, status: SavedItemStatus): Effect.Effect<void>;
    /** The Reminders switch: the list starts over. */
    setRemindersOnly(
      accountId: string,
      workspaceId: string,
      remindersOnly: boolean,
    ): Effect.Effect<void>;
    /** "Show more": the page after those shown, if any. */
    loadMore(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Saves message `messageId` of channel `key`, with a reminder or none. */
    saveMessage(
      key: ChannelKey,
      messageId: string,
      remindAt: DateTime.Utc | null | undefined,
    ): Effect.Effect<SavedItemAnswer>;
    /** Removes message `messageId` of channel `key` from Saved. */
    unsaveMessage(key: ChannelKey, messageId: string): Effect.Effect<SavedItemAnswer>;
    /** Changes one saved item's status, reminder, or both. */
    updateItem(
      accountId: string,
      workspaceId: string,
      savedItemId: string,
      change: UpdateSavedItemRequest,
    ): Effect.Effect<SavedItemChanged>;
    /**
     * One saved item as it is now, on whichever tab, for a panel whose item
     * left the list; `undefined` when it is not found or cannot be read.
     */
    findItem(
      accountId: string,
      workspaceId: string,
      savedItemId: string,
    ): Effect.Effect<SavedItem | undefined>;
    /** Removes one saved item. */
    deleteItem(
      accountId: string,
      workspaceId: string,
      savedItemId: string,
    ): Effect.Effect<SavedItemAnswer>;
    /**
     * Shows channel `key` and, there, the item's thread (with a
     * `parentMessageId`), then loads older pages until its message is.
     */
    openItem(key: ChannelKey, place: SavedItemPlace): Effect.Effect<void>;
  }
>()("@zeke/desktop/SavedItems") {
  static readonly layer = Layer.effect(SavedItems, makeSavedItems);
}
