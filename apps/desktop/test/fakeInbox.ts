import type { InboxViewEncoded } from "@zeke/shared";
import type { InboxZekeApi } from "../src/inboxIpc.ts";

/**
 * The Inbox's part of the fake `window.zeke` (`stubZeke`): each call
 * records itself in `inboxCalls` and answers the current view;
 * `pushInbox` acts as the main process sending a new one. `answerInbox`
 * stands in for the main process's answer to a call, as `answerThreads`
 * does for the followed threads.
 */

export const emptyInbox: InboxViewEncoded = { _tag: "InboxView", workspace: null };

export type InboxCall = Exclude<keyof InboxZekeApi, "inbox" | "onInboxChanged">;

export interface InboxCallRecord {
  readonly name: InboxCall;
  readonly args: ReadonlyArray<unknown>;
}

export interface FakeInboxOptions {
  readonly inbox?: InboxViewEncoded;
  readonly answerInbox?: Partial<Record<InboxCall, InboxViewEncoded>>;
  /** When `openInboxItem` answers, after it is recorded; at once by default. */
  readonly inboxOpened?: () => Promise<void>;
}

export function fakeInboxApi(options: FakeInboxOptions) {
  let current = options.inbox ?? emptyInbox;
  const listeners = new Set<(view: InboxViewEncoded) => void>();
  const inboxCalls: Array<InboxCallRecord> = [];
  const respond = (name: InboxCall, ...args: ReadonlyArray<unknown>) => {
    inboxCalls.push({ name, args });
    current = options.answerInbox?.[name] ?? current;
    return Promise.resolve(current);
  };
  const api: InboxZekeApi = {
    inbox: () => Promise.resolve(current),
    refreshInbox: (...args) => respond("refreshInbox", ...args),
    setInboxFilter: (...args) => respond("setInboxFilter", ...args),
    setInboxUnreadsOnly: (...args) => respond("setInboxUnreadsOnly", ...args),
    loadMoreInbox: (...args) => respond("loadMoreInbox", ...args),
    markInboxItemRead: (...args) => respond("markInboxItemRead", ...args),
    markAllInboxRead: (...args) => respond("markAllInboxRead", ...args),
    openInboxItem: (...args) =>
      respond("openInboxItem", ...args).then(() => options.inboxOpened?.()),
    onInboxChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    api,
    inboxCalls,
    pushInbox: (view: InboxViewEncoded) => {
      current = view;
      for (const listener of listeners) listener(view);
    },
  };
}
