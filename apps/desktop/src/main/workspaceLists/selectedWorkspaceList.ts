import { NotSignedIn } from "@zeke/shared";
import { type Duration, Effect, Ref, Result } from "effect";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import { makeCoalesced } from "../coalesced.ts";
import { Live } from "../live/Live.ts";
import type { HeardNotice } from "../live/noticeFollowers.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  type AnyPagedList,
  isListOf,
  type LoadOf,
  type PageSizes,
  startFirstPage,
  startMore,
  withFirstPageFailed,
  withMoreFailed,
} from "./pagedList.ts";

/** How a page's load fails: anything named, as every `ServerApi` failure is. */
type FetchFailure = Parameters<typeof describeFailure>[0];

/** What one list of the selected workspace (the Inbox, the followed threads) brings of its own. */
export interface SelectedWorkspaceListOptions<S extends AnyPagedList, Page> {
  /** Names the list in fixed log sentences ("the Inbox"), and its coalesced reload. */
  readonly name: string;
  readonly listFor: (accountId: string, workspaceId: string) => S;
  readonly sizes: PageSizes;
  /** Asks the server for the page `started` describes, with `token`. */
  readonly fetch: (token: string, started: LoadOf<S>) => Effect.Effect<Page, FetchFailure>;
  readonly withFirstPage: (state: S, load: number, page: Page) => S;
  readonly withMorePage: (state: S, load: number, page: Page) => S;
  /** What people read when the first page, or an older one, could not be read. */
  readonly notices: { readonly notLoaded: string; readonly notLoadedMore: string };
  /** How long a notice's reload waits, so a burst of notices reads the list once. */
  readonly reloadDelay: Duration.Input;
  /** Tells the window of every change. */
  readonly publish: (state: S | undefined) => Effect.Effect<void>;
}

/**
 * Holds one list of the selected workspace (`pagedList.ts`), loads it and
 * keeps it live; `Inbox` and `FollowedThreads` add what is theirs on top.
 *
 * - It follows the selected workspace (`Workspaces.follow`) and loads its
 *   first page at once, so the rail's badge and the Threads dot show from
 *   any place. Each account's `signed-in` token only; a token the server
 *   refused (401) is not used again by the loads that start by themselves
 *   until `Accounts` has checked it (`Accounts.follow`): the person's own
 *   asks still go. A refused token is forgotten once `Accounts` confirms
 *   it, or once the account no longer holds it (signed out, signed in
 *   again), so no token outlives its session here.
 * - `start` hears every live notice of the workspace held
 *   (`Live.followNotices`) and hands it to the list, which decides; a
 *   reload (`reloadSoon`) is coalesced and a moment later, so a burst
 *   reads the list once or twice, never emptying what is shown meanwhile.
 * - A pick (`latestPick`) is numbered: only the latest acts, and none
 *   once another workspace is selected.
 *
 * Nothing here logs an id, a name or a text: fixed sentences, with at most
 * a failure's name.
 */
export const makeSelectedWorkspaceList = <S extends AnyPagedList, Page>(
  options: SelectedWorkspaceListOptions<S, Page>,
) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const workspaces = yield* Workspaces;
    const live = yield* Live;
    const scope = yield* Effect.scope;
    const coalesced = yield* makeCoalesced(scope);
    const state = yield* Ref.make<S | undefined>(undefined);
    // One counter for every load, across workspaces and queries.
    let lastLoad = 0;
    /** The number of the latest pick: an older one stops (see `latestPick`). */
    let lastPick = 0;
    /** Sessions whose token the server answered 401 for: no load that starts by itself uses them. */
    let refused: ReadonlyArray<SignedInSession> = [];
    const isRefused = (session: SignedInSession) =>
      refused.some((each) => each.token === session.token);

    const current = Ref.get(state);

    /** Changes the list in one step, and tells the window. */
    const modify = <A>(change: (latest: S | undefined) => readonly [A, S | undefined]) =>
      Ref.modify(state, change).pipe(
        Effect.tap(() => Effect.flatMap(Ref.get(state), options.publish)),
      );

    /** `update` on the workspace `accountId` / `workspaceId`, if it is still the one held. */
    const updateFor = (accountId: string, workspaceId: string, update: (latest: S) => S) =>
      modify(
        (latest) =>
          [undefined, isListOf(latest, accountId, workspaceId) ? update(latest) : latest] as const,
      );

    /** The account's `signed-in` session, if any. */
    const sessionOf = (accountId: string) =>
      Effect.map(accounts.signedInSessions, (sessions) =>
        sessions.find((session) => session.accountId === accountId),
      );

    /** A failure's 401 for `session`: its token waits for `Accounts`' check. */
    const noteRefusal = (failure: unknown, session: SignedInSession) =>
      Effect.gen(function* () {
        if (!(failure instanceof NotSignedIn)) {
          return;
        }
        if (!isRefused(session)) {
          refused = [...refused, session];
        }
        yield* Effect.forkIn(accounts.checkAccounts, scope);
      });

    /** Runs `started` with `session`, and records its answer. */
    const runLoad = (started: LoadOf<S>, session: SignedInSession, more: boolean) =>
      Effect.gen(function* () {
        const answer = yield* options.fetch(session.token, started).pipe(Effect.result);
        const { accountId, workspaceId, load } = started;
        if (Result.isSuccess(answer)) {
          yield* updateFor(accountId, workspaceId, (latest) =>
            more
              ? options.withMorePage(latest, load, answer.success)
              : options.withFirstPage(latest, load, answer.success),
          );
          return;
        }
        yield* Effect.logWarning(
          `Loading ${options.name} failed: ${describeFailure(answer.failure)}`,
        );
        yield* noteRefusal(answer.failure, session);
        yield* updateFor(accountId, workspaceId, (latest) =>
          more
            ? withMoreFailed(latest, load, options.notices.notLoadedMore)
            : withFirstPageFailed(latest, load, options.notices.notLoaded),
        );
      });

    /**
     * Reads the first page of the workspace held again (as many as shown),
     * and waits for it. `byPerson`: the person asked, so a refused token is
     * tried all the same.
     */
    const loadFirstPage = (byPerson: boolean) =>
      Effect.gen(function* () {
        const held = yield* current;
        if (held === undefined) {
          return;
        }
        const session = yield* sessionOf(held.accountId);
        if (session === undefined || (!byPerson && isRefused(session))) {
          return;
        }
        const started = yield* modify((latest) => {
          if (!isListOf(latest, held.accountId, held.workspaceId)) {
            return [undefined, latest] as const;
          }
          const [load, next] = startFirstPage(latest, lastLoad, options.sizes);
          lastLoad = load.load;
          return [load, next] as const;
        });
        if (started !== undefined) {
          yield* runLoad(started, session, false);
        }
      });

    /** A reload a moment from now, coalesced per workspace. */
    const reloadSoon = (accountId: string, workspaceId: string) =>
      coalesced(
        `${options.name} ${accountId} ${workspaceId}`,
        Effect.gen(function* () {
          yield* Effect.sleep(options.reloadDelay);
          if (isListOf(yield* current, accountId, workspaceId)) {
            yield* loadFirstPage(false);
          }
        }),
      );

    /** Whether `accountId` / `workspaceId` is the workspace held, else logs. */
    const holdsOrLog = (accountId: string, workspaceId: string) =>
      Effect.gen(function* () {
        if (isListOf(yield* current, accountId, workspaceId)) {
          return true;
        }
        yield* Effect.logWarning(
          `The window acted on ${options.name} of a workspace not on screen; nothing was done.`,
        );
        return false;
      });

    /** Forgets the refused tokens `Accounts` confirmed since, or that no account holds now. */
    const forgetSettledRefusals = Effect.gen(function* () {
      const signedIn = new Set((yield* accounts.signedInSessions).map((each) => each.token));
      const kept: Array<SignedInSession> = [];
      for (const session of refused) {
        if (!signedIn.has(session.token) && (yield* accounts.holdsToken(session))) {
          kept.push(session);
        }
      }
      refused = kept;
    });

    /** The selected workspace changed, or the accounts: start over for another, load a new one. */
    const selectionChanged = Effect.gen(function* () {
      const selected = (yield* workspaces.view).selected;
      yield* forgetSettledRefusals;
      const startOver = yield* modify((latest) => {
        if (selected === null) {
          return [false, undefined] as const;
        }
        if (isListOf(latest, selected.accountId, selected.workspaceId)) {
          return [latest.status === "idle" || latest.status === "error", latest] as const;
        }
        return [true, options.listFor(selected.accountId, selected.workspaceId)] as const;
      });
      if (startOver) {
        yield* Effect.forkIn(loadFirstPage(false), scope);
      }
    });

    return {
      current,
      modify,
      updateFor,
      sessionOf,
      noteRefusal,
      holdsOrLog,
      reloadSoon,
      /** Reads the list of the workspace on screen again, now (Try again). */
      refresh: (accountId: string, workspaceId: string) =>
        Effect.gen(function* () {
          if (yield* holdsOrLog(accountId, workspaceId)) {
            yield* loadFirstPage(true);
          }
        }),
      /** Starts the list over with `change` (a filter, the Unreads switch), then loads it. */
      restartWith: (accountId: string, workspaceId: string, change: (latest: S) => S) =>
        Effect.gen(function* () {
          if (!(yield* holdsOrLog(accountId, workspaceId))) {
            return;
          }
          yield* updateFor(accountId, workspaceId, change);
          yield* loadFirstPage(true);
        }),
      /** "Show older …": the page after those shown, if any. */
      loadMore: (accountId: string, workspaceId: string) =>
        Effect.gen(function* () {
          if (!(yield* holdsOrLog(accountId, workspaceId))) {
            return;
          }
          const session = yield* sessionOf(accountId);
          if (session === undefined) {
            return;
          }
          const started = yield* modify((latest) => {
            if (!isListOf(latest, accountId, workspaceId)) {
              return [undefined, latest] as const;
            }
            const [load, next] = startMore(latest, lastLoad, options.sizes);
            if (load !== undefined) {
              lastLoad = load.load;
            }
            return [load, next] as const;
          });
          if (started !== undefined) {
            yield* runLoad(started, session, true);
          }
        }),
      /**
       * Numbers a new pick in the workspace `accountId` / `workspaceId`,
       * and answers whether it is still the latest: false once another was
       * picked, or another workspace selected, so it stops before its next
       * step (and its notice).
       */
      latestPick: (accountId: string, workspaceId: string) =>
        Effect.sync(() => {
          lastPick += 1;
          const pick = lastPick;
          return Effect.map(
            current,
            (latest) => pick === lastPick && isListOf(latest, accountId, workspaceId),
          );
        }),
      /**
       * Follows the selected workspace, the accounts and every live notice
       * (`onNotice` hears those of the workspace held, and must not wait),
       * and loads the workspace selected now.
       */
      start: (onNotice: (heard: HeardNotice, held: S) => Effect.Effect<void>) =>
        Effect.gen(function* () {
          const followSelection = Effect.forkIn(selectionChanged, scope).pipe(Effect.asVoid);
          yield* workspaces.follow(followSelection);
          yield* accounts.follow(followSelection);
          yield* live.followNotices((heard) =>
            Effect.forkIn(
              Effect.gen(function* () {
                const held = yield* current;
                if (isListOf(held, heard.accountId, heard.workspaceId)) {
                  yield* onNotice(heard, held);
                }
              }),
              scope,
            ).pipe(Effect.asVoid),
          );
          yield* selectionChanged;
        }),
    };
  });
