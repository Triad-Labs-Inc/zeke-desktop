import type { InboxFilter, InboxView, MarkInboxItemReadRequest } from "@zeke/shared";
import { inboxItemKeyOf } from "@zeke/shared/inboxFilters";
import { Context, Duration, Effect, Layer, Result } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { Messages } from "../messages/Messages.ts";
import { makePagingTask, openMessageOnScreen } from "../messages/openMessageOnScreen.ts";
import { ServerApi } from "../ServerApi.ts";
import { makeSelectedWorkspaceList } from "../workspaceLists/selectedWorkspaceList.ts";
import {
  inboxFor,
  inboxPageSizes,
  type InboxState,
  isInboxOf,
  type MarkAnswered,
  noticeChangesInbox,
  type SavedReminderRef,
  type StartedInboxLoad,
  startMarkAll,
  withFilter,
  withFirstPage,
  withItemMarked,
  withItemReadAnswered,
  withItemReadFailed,
  withMarkAllAnswered,
  withMarkAllFailed,
  withMorePage,
  withReminderSettled,
  withUnreadsOnly,
} from "./inboxLists.ts";

/**
 * The selected workspace's Inbox, kept live, marking its items read, and
 * opening one. The rules of the list are in `inboxLists.ts`; this file
 * holds it, loads it and acts.
 *
 * - It holds and loads the list as `selectedWorkspaceList.ts` does for
 *   every list of the selected workspace, so the rail's Inbox badge shows
 *   from any place.
 * - It hears every live notice (`Live.followNotices`) and reads the first
 *   page again for those that may change it (`noticeChangesInbox`): a
 *   mention, a reply, a reaction to the person's message, a mark on
 *   another computer, a saved message's reminder, a channel muted, a
 *   channel or thread read, and every catch-up after a connection opened;
 *   coalesced and a moment later, so a burst reads it once or twice, never
 *   emptying what is shown meanwhile.
 * - Marking read (`markItemRead`, `markAllRead`) shows at once, asks the
 *   server, and puts back what it changed when the server refuses, with
 *   one calm sentence in the view's `error`. The server then tells the
 *   person's other computers (`InboxChanged`).
 * - Opening an item (`openItem`) shows its channel (the person's own, or
 *   a public one only viewed) exactly as from the sidebar, then opens its
 *   thread for a reply or a thread, or closes any thread for a message of
 *   the main list, so replying, reacting and the rest work the same there.
 *   The window brings the item's message into view beside its list itself:
 *   a reveal asked of `Messages` is a notification's, which leaves the
 *   Inbox for the channel.
 *
 * Nothing here logs an id, a name or a text: fixed sentences, with at
 * most a failure's name.
 */

/** Hears about every change, to pass it on to the window. */
export class InboxListener extends Context.Service<
  InboxListener,
  { changed(view: InboxView): Effect.Effect<void> }
>()("@zeke/desktop/InboxListener") {}

/** What people read when something here goes wrong. No ids, codes or jargon. */
export const inboxNotices = {
  notLoaded: "Zeke could not load your Inbox.",
  notLoadedMore: "Zeke could not load older activity. Try again in a moment.",
  notMarked: "Zeke could not mark that as read. Try again in a moment.",
  notMarkedAll: "Zeke could not mark everything as read. Try again in a moment.",
  itemNotOpened: "Zeke could not open that. It may be in a channel you cannot see now.",
} as const;

/** Where an item is in its channel: its thread's parent (`null` for the main list), and its message. */
export interface InboxItemPlace {
  readonly parentMessageId: string | null;
  readonly messageId: string | null;
}

/** How long a notice's reload waits, so a burst of notices reads the Inbox once. */
export const inboxReloadDelay = Duration.millis(400);

/** The list as the window gets it. */
const viewOf = (current: InboxState | undefined): InboxView => ({
  _tag: "InboxView",
  workspace:
    current === undefined
      ? null
      : {
          accountId: current.accountId,
          workspaceId: current.workspaceId,
          filter: current.query.filter,
          unreadsOnly: current.query.unreadsOnly,
          items: current.items,
          unreadCount: current.unreadCount,
          hasMore: current.hasMore,
          reloading: current.loadingFirst,
          loadingMore: current.loadingMore,
          status: current.status,
          error: current.error,
          markingAllRead: current.markAll !== null,
        },
});

const makeInbox = Effect.gen(function* () {
  const channels = yield* Channels;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const listener = yield* InboxListener;
  const paging = yield* makePagingTask;

  const list = yield* makeSelectedWorkspaceList({
    name: "the Inbox",
    listFor: inboxFor,
    sizes: inboxPageSizes,
    fetch: (token, started: StartedInboxLoad) =>
      server.inbox(token, started.workspaceId, {
        filter: started.query.filter,
        unreadsOnly: started.query.unreadsOnly,
        limit: started.limit,
        before: started.before,
      }),
    withFirstPage,
    withMorePage,
    notices: inboxNotices,
    reloadDelay: inboxReloadDelay,
    publish: (current) => listener.changed(viewOf(current)),
  });

  /**
   * Applies a mark's answer to the workspace held; a count dropped as
   * older than another reads the list again, for the server's own.
   */
  const takeAnswer = (
    accountId: string,
    workspaceId: string,
    answered: (current: InboxState) => MarkAnswered,
  ) =>
    Effect.gen(function* () {
      const staleCount = yield* list.modify((current) => {
        if (!isInboxOf(current, accountId, workspaceId)) {
          return [false, current] as const;
        }
        const next = answered(current);
        return [next.staleCount, next.state] as const;
      });
      if (staleCount) {
        yield* list.reloadSoon(accountId, workspaceId);
      }
    });

  const markItemRead = (
    accountId: string,
    workspaceId: string,
    request: MarkInboxItemReadRequest,
  ) =>
    Effect.gen(function* () {
      if (!(yield* list.holdsOrLog(accountId, workspaceId))) {
        return;
      }
      const session = yield* list.sessionOf(accountId);
      if (session === undefined) {
        return;
      }
      const itemKey =
        request.kind === "doc_comment"
          ? inboxItemKeyOf(request.kind, request.commentId)
          : request.kind === "doc_public_link"
            ? inboxItemKeyOf(request.kind, request.docId)
            : inboxItemKeyOf(request.kind, request.messageId);
      const markId = yield* list.modify((current) => {
        if (!isInboxOf(current, accountId, workspaceId)) {
          return [undefined, current] as const;
        }
        const marked = withItemMarked(current, itemKey);
        return [marked.markId, marked.state] as const;
      });
      if (markId === undefined) {
        return;
      }
      const answer = yield* server
        .markInboxItemRead(session.token, workspaceId, request)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* takeAnswer(accountId, workspaceId, (current) =>
          withItemReadAnswered(current, itemKey, answer.success.unreadCount, markId),
        );
        return;
      }
      yield* Effect.logWarning(
        `Marking an Inbox item read failed: ${describeFailure(answer.failure)}`,
      );
      yield* list.noteRefusal(answer.failure, session);
      yield* list.updateFor(accountId, workspaceId, (current) =>
        withItemReadFailed(current, itemKey, inboxNotices.notMarked),
      );
      yield* list.reloadSoon(accountId, workspaceId);
    });

  const markAllRead = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (!(yield* list.holdsOrLog(accountId, workspaceId))) {
        return;
      }
      const session = yield* list.sessionOf(accountId);
      if (session === undefined) {
        return;
      }
      const markId = yield* list.modify((current) => {
        if (!isInboxOf(current, accountId, workspaceId)) {
          return [undefined, current] as const;
        }
        const started = startMarkAll(current);
        return started === undefined
          ? ([undefined, current] as const)
          : ([started.markId, started.state] as const);
      });
      if (markId === undefined) {
        return;
      }
      const answer = yield* server.markAllInboxRead(session.token, workspaceId).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* takeAnswer(accountId, workspaceId, (current) =>
          withMarkAllAnswered(current, answer.success.unreadCount, markId),
        );
        return;
      }
      yield* Effect.logWarning(`Marking the Inbox read failed: ${describeFailure(answer.failure)}`);
      yield* list.noteRefusal(answer.failure, session);
      yield* list.updateFor(accountId, workspaceId, (current) =>
        withMarkAllFailed(current, inboxNotices.notMarkedAll),
      );
      yield* list.reloadSoon(accountId, workspaceId);
    });

  const openItem = (key: ChannelKey, target: InboxItemPlace) =>
    Effect.gen(function* () {
      if (!(yield* list.holdsOrLog(key.accountId, key.workspaceId))) {
        return;
      }
      const isLatest = yield* list.latestPick(key.accountId, key.workspaceId);
      // The window brings the item's message into view beside its list itself.
      yield* openMessageOnScreen(channels, messages, {
        key,
        place: target,
        isLatest,
        paging,
        notice: inboxNotices.itemNotOpened,
        what: "An Inbox item",
      });
    });

  const reminderSettled = (accountId: string, workspaceId: string, saved: SavedReminderRef) =>
    Effect.gen(function* () {
      yield* list.updateFor(accountId, workspaceId, (current) =>
        withReminderSettled(current, saved),
      );
      yield* list.reloadSoon(accountId, workspaceId);
    });

  yield* list.start((heard, held) =>
    noticeChangesInbox(held, heard.notice)
      ? list.reloadSoon(heard.accountId, heard.workspaceId)
      : Effect.void,
  );

  return Inbox.of({
    view: Effect.map(list.current, viewOf),
    refresh: list.refresh,
    setFilter: (accountId, workspaceId, filter) =>
      list.restartWith(accountId, workspaceId, (current) => withFilter(current, filter)),
    setUnreadsOnly: (accountId, workspaceId, unreadsOnly) =>
      list.restartWith(accountId, workspaceId, (current) => withUnreadsOnly(current, unreadsOnly)),
    loadMore: list.loadMore,
    markItemRead,
    markAllRead,
    reminderSettled,
    openItem,
  });
});

export class Inbox extends Context.Service<
  Inbox,
  {
    /** The selected workspace's Inbox, as the window gets it. */
    readonly view: Effect.Effect<InboxView>;
    /** Reads the Inbox of the workspace on screen again, now (Try again). */
    refresh(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** A filter pill: the list starts over with that kind of item. */
    setFilter(accountId: string, workspaceId: string, filter: InboxFilter): Effect.Effect<void>;
    /** The Unreads switch: the list starts over with only unread items, or all. */
    setUnreadsOnly(
      accountId: string,
      workspaceId: string,
      unreadsOnly: boolean,
    ): Effect.Effect<void>;
    /** "Show older activity": the page after those shown, if any. */
    loadMore(accountId: string, workspaceId: string): Effect.Effect<void>;
    /** Marks one item read (see the top of this file). */
    markItemRead(
      accountId: string,
      workspaceId: string,
      request: MarkInboxItemReadRequest,
    ): Effect.Effect<void>;
    /** "Mark all read" (see the top of this file). */
    markAllRead(accountId: string, workspaceId: string): Effect.Effect<void>;
    /**
     * The saved message no longer has a reminder that fired (completed,
     * snoozed, no longer saved): its item goes now, and the list is read again
     * a moment later.
     */
    reminderSettled(
      accountId: string,
      workspaceId: string,
      saved: SavedReminderRef,
    ): Effect.Effect<void>;
    /**
     * Shows channel `key` and, there, the item's thread (with a
     * `parentMessageId`) or its main list alone (`null`), then loads older
     * pages there until the item's `messageId` is loaded (`pageBackTo`).
     */
    openItem(key: ChannelKey, target: InboxItemPlace): Effect.Effect<void>;
  }
>()("@zeke/desktop/Inbox") {
  static readonly layer = Layer.effect(Inbox, makeInbox);
}
