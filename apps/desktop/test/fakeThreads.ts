import type { FollowedThreadsViewEncoded } from "@zeke/shared";
import type { ThreadsZekeApi } from "../src/threadsIpc.ts";

/**
 * The followed threads' part of the fake `window.zeke` (`stubZeke`): each
 * call records itself in `threadCalls` and answers the current view;
 * `pushFollowedThreads` acts as the main process sending a new one.
 * `answerThreads` stands in for the main process's answer to a call, as
 * `answerChannels` does for the channels.
 */

export const emptyFollowedThreads: FollowedThreadsViewEncoded = {
  _tag: "FollowedThreadsView",
  workspace: null,
};

export type ThreadsCall = Exclude<
  keyof ThreadsZekeApi,
  "getFollowedThreads" | "onFollowedThreadsChanged"
>;

export interface ThreadsCallRecord {
  readonly name: ThreadsCall;
  readonly args: ReadonlyArray<unknown>;
}

export interface FakeThreadsOptions {
  readonly followedThreads?: FollowedThreadsViewEncoded;
  readonly answerThreads?: Partial<Record<ThreadsCall, FollowedThreadsViewEncoded>>;
  /** What Follow answers: whether the server took it; `true` by default. */
  readonly followTaken?: boolean;
  /** When opening a thread answers: at once by default. */
  readonly threadOpened?: () => Promise<void>;
}

export function fakeThreadsApi(options: FakeThreadsOptions) {
  let current = options.followedThreads ?? emptyFollowedThreads;
  const listeners = new Set<(view: FollowedThreadsViewEncoded) => void>();
  const threadCalls: Array<ThreadsCallRecord> = [];
  const respond = (name: ThreadsCall, ...args: ReadonlyArray<unknown>) => {
    threadCalls.push({ name, args });
    current = options.answerThreads?.[name] ?? current;
    return Promise.resolve(current);
  };
  const api: ThreadsZekeApi = {
    getFollowedThreads: () => Promise.resolve(current),
    refreshFollowedThreads: (...args) => respond("refreshFollowedThreads", ...args),
    setThreadsUnreadsOnly: (...args) => respond("setThreadsUnreadsOnly", ...args),
    loadMoreFollowedThreads: (...args) => respond("loadMoreFollowedThreads", ...args),
    setThreadFollow: (...args) =>
      respond("setThreadFollow", ...args).then(() => options.followTaken ?? true),
    openFollowedThread: (...args) =>
      respond("openFollowedThread", ...args).then(() => options.threadOpened?.()),
    revealThreadParent: (...args) => respond("revealThreadParent", ...args).then(() => undefined),
    onFollowedThreadsChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    api,
    threadCalls,
    pushFollowedThreads: (view: FollowedThreadsViewEncoded) => {
      current = view;
      for (const listener of listeners) listener(view);
    },
  };
}
