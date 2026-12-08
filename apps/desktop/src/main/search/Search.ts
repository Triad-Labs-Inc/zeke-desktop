import {
  InvalidWorkspaceRequest,
  NotSignedIn,
  SearchResults,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  type WorkspaceSearchOptions,
} from "@zeke/shared";
import { Context, Effect, Layer, Result, Schema } from "effect";
import type { SearchAnswer } from "../../searchIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ChannelKey } from "../channelKey.ts";
import { Channels } from "../channels/Channels.ts";
import { Messages } from "../messages/Messages.ts";
import { makePagingTask, openMessageOnScreen } from "../messages/openMessageOnScreen.ts";
import type { MessagePlace } from "../messages/pageBackTo.ts";
import { ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * Workspace search for the window: a page of results asked of the server
 * with the account's own token, and opening a hit where it was written.
 *
 * - A search answers a page (`SearchResults`, encoded for IPC) or one calm
 *   sentence, never a failure the window must catch: signed out (the
 *   token is then checked again, as every 401 is), the workspace gone,
 *   a request the server refused, or no server.
 * - Opening a hit shows its channel as the Inbox does
 *   (`openMessageOnScreen`: the person's own, or a public one only
 *   viewed), and for a message or a file opens its thread for a reply or
 *   closes any thread, then, in the background, pages back until its
 *   message is loaded and asks the window to bring it into view
 *   (`Messages.revealMessage`), as a notification's click does. A channel
 *   found by name only shows. Each open is numbered: only the latest acts,
 *   so a slow page back never pulls the person to an older hit; the window
 *   showing its results again, or moving anywhere else, stops it too
 *   (`stopOpening`).
 *
 * Nothing here logs an id, a name or the words searched: fixed sentences,
 * with at most a failure's name.
 */

/** What people read when a search or an open goes wrong. No ids, codes or jargon. */
export const searchNotices = {
  signedOut: "Sign in again to search this workspace.",
  noWorkspace: "This workspace is no longer available to you.",
  notAllowed: "You cannot search this workspace.",
  refused: "Zeke could not run that search. Try other words.",
  unreachable: "Zeke could not reach the server. Check your connection and try again.",
  notOpened: "Zeke could not open that. It may be in a channel you cannot see now.",
} as const;

const encodeSearchResults = Schema.encodeSync(SearchResults);

/** The sentence for a failed search, by its failure. */
const noticeOf = (failure: unknown) =>
  failure instanceof NotSignedIn
    ? searchNotices.signedOut
    : failure instanceof WorkspaceNotFound
      ? searchNotices.noWorkspace
      : failure instanceof WorkspaceActionNotAllowed
        ? searchNotices.notAllowed
        : failure instanceof InvalidWorkspaceRequest
          ? searchNotices.refused
          : searchNotices.unreachable;

const makeSearch = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const channels = yield* Channels;
  const messages = yield* Messages;
  const server = yield* ServerApi;
  const scope = yield* Effect.scope;
  const paging = yield* makePagingTask;
  /** The number of the latest open: an older one stops before its next step. */
  let latest = 0;

  const searchWorkspace = (
    accountId: string,
    workspaceId: string,
    options: WorkspaceSearchOptions,
  ): Effect.Effect<SearchAnswer> =>
    Effect.gen(function* () {
      const session = (yield* accounts.signedInSessions).find(
        (candidate) => candidate.accountId === accountId,
      );
      if (session === undefined) {
        return { status: "error", message: searchNotices.signedOut } as const;
      }
      const answer = yield* server
        .searchWorkspace(session.token, workspaceId, options)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return { status: "loaded", results: encodeSearchResults(answer.success) } as const;
      }
      yield* Effect.logWarning(`Searching a workspace failed: ${describeFailure(answer.failure)}`);
      if (answer.failure instanceof NotSignedIn) {
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      }
      return { status: "error", message: noticeOf(answer.failure) } as const;
    });

  const stopOpening = Effect.suspend(() => {
    latest += 1;
    return paging.stop;
  });

  const openResult = (key: ChannelKey, place: MessagePlace | null) =>
    Effect.gen(function* () {
      const { accountId, workspaceId } = key;
      latest += 1;
      const open = latest;
      const isLatest = Effect.map(
        workspaces.view,
        (view) =>
          open === latest &&
          view.selected?.accountId === accountId &&
          view.selected.workspaceId === workspaceId,
      );
      if (!(yield* isLatest)) {
        yield* paging.stop;
        yield* Effect.logWarning("The window opened a search result of a workspace not on screen.");
        return;
      }
      yield* openMessageOnScreen(channels, messages, {
        key,
        place,
        isLatest,
        paging,
        notice: searchNotices.notOpened,
        what: "A search result",
        // Brought into view once loaded: a message of the main list, or a
        // reply in its thread's panel. Not found, the channel shows alone.
        onReady: (found) =>
          place !== null && found
            ? messages.revealMessage(key, place.messageId, place.parentMessageId ?? undefined)
            : messages.revealMessage(key, null),
      });
    });

  return Search.of({ searchWorkspace, openResult, stopOpening });
});

export class Search extends Context.Service<
  Search,
  {
    /** A page of results for `options`, or why there is none (see the top of this file). */
    searchWorkspace(
      accountId: string,
      workspaceId: string,
      options: WorkspaceSearchOptions,
    ): Effect.Effect<SearchAnswer>;
    /**
     * Shows channel `key` and, for a message (`place`), its thread (with a
     * `parentMessageId`) or its main list alone, then brings it into view;
     * `null` shows the channel alone (see the top of this file).
     */
    openResult(key: ChannelKey, place: MessagePlace | null): Effect.Effect<void>;
    /**
     * The window shows its results again, or the person moved elsewhere
     * (Members, the Inbox, another channel): an open still paging back
     * stops, so its message no longer pulls the window away from there.
     */
    readonly stopOpening: Effect.Effect<void>;
  }
>()("@zeke/desktop/Search") {
  static readonly layer = Layer.effect(Search, makeSearch);
}
