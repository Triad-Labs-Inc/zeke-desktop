import { WorkspaceActionNotAllowed } from "@zeke/shared";
import { Effect, Result } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { SlackCallFailure } from "../ServerApi.ts";
import type { SlackState } from "./slackLists.ts";
import {
  finishTabLoad,
  type StartedTabLoad,
  startTabLoad,
  startWantedTabLoad,
  type TabKind,
  type TabRequest,
  withTabShown,
  withTabWanted,
} from "./slackPagedLists.ts";

/** What every tab's runner needs from `Slack`. */
export interface TabDeps {
  readonly getState: Effect.Effect<SlackState>;
  readonly modifyState: <A>(
    modify: (current: SlackState) => readonly [A, SlackState],
  ) => Effect.Effect<A>;
  readonly updateState: (update: (current: SlackState) => SlackState) => Effect.Effect<void>;
  /** The account's session for an action on the workspace on screen, or `undefined`. */
  readonly sessionFor: (
    accountId: string,
    workspaceId: string,
  ) => Effect.Effect<SignedInSession | undefined>;
  /** Repairs what a refusal says is out of date: a 401 or a workspace gone. */
  readonly afterRefusal: (
    session: SignedInSession,
    workspaceId: string | undefined,
    failure: SlackCallFailure,
  ) => Effect.Effect<void>;
}

/**
 * Runs a paged tab's loads (`slackPagedLists.ts` says the rules): its
 * searches, its next pages, its reloads, and the window saying whether it
 * shows the tab. `fetchPage` asks the server for one page; `what` names
 * the tab's rows in the log ("Slack's people").
 */
export const makeTabLoads = <Row extends { readonly id: string }, Failure, Extra, Page, Filter>(
  kind: TabKind<Row, Failure, Extra, Page, Filter>,
  fetchPage: (load: StartedTabLoad<Filter>) => Effect.Effect<Page, SlackCallFailure>,
  what: string,
  deps: TabDeps,
) => {
  const { getState, modifyState, updateState, sessionFor, afterRefusal } = deps;

  const runLoad = (load: StartedTabLoad<Filter>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const answer = yield* fetchPage(load).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const reloadNow = yield* modifyState((current) =>
          finishTabLoad(kind, current, load.number, { kind: "page", page: answer.success }),
        );
        if (reloadNow) {
          yield* loadTab({ kind: "reload" });
        }
        return;
      }
      yield* Effect.logWarning(`Loading ${what} failed: ${describeFailure(answer.failure)}`);
      const latest = kind.get(yield* getState).list?.load?.number === load.number;
      const reloadNow = yield* modifyState((current) =>
        finishTabLoad(kind, current, load.number, {
          kind: "failed",
          refused: answer.failure instanceof WorkspaceActionNotAllowed,
        }),
      );
      if (latest) {
        yield* afterRefusal(
          { accountId: load.accountId, token: load.token },
          load.workspaceId,
          answer.failure,
        );
      }
      if (reloadNow) {
        yield* loadTab({ kind: "reload" });
      }
    });

  const loadTab = (request: TabRequest<Filter>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const started = yield* modifyState((current) => startTabLoad(kind, current, request));
      if (started !== undefined) {
        yield* runLoad(started);
      }
    });

  /** Runs `request` for the workspace on screen through `accountId` only. */
  const onScreen = (accountId: string, workspaceId: string, request: TabRequest<Filter>) =>
    Effect.gen(function* () {
      if ((yield* sessionFor(accountId, workspaceId)) !== undefined) {
        yield* loadTab(request);
      }
    });

  return {
    /** Loads the tab's first page for `query` (empty for everyone) and `filter`. */
    search: (accountId: string, workspaceId: string, query: string, filter: Filter) =>
      // A search comes from the tab on screen, whatever order its report
      // and the search reached this process in.
      // The ask is kept, so it starts once it can if it cannot now.
      updateState((current) =>
        withTabShown(
          kind,
          withTabWanted(kind, current, accountId, workspaceId, query, filter),
          accountId,
          workspaceId,
          true,
        ),
      ).pipe(Effect.andThen(onScreen(accountId, workspaceId, { kind: "search", query, filter }))),
    /** Loads the tab's next page. */
    more: (accountId: string, workspaceId: string) =>
      onScreen(accountId, workspaceId, { kind: "more" }),
    /**
     * Starts the search the window asked for, if it could not start then
     * and can now: after every change of the target (its workspace on
     * screen, its token).
     */
    loadWanted: Effect.gen(function* () {
      // Most changes start nothing: no write, so the window is told nothing.
      if (startWantedTabLoad(kind, yield* getState)[0] === undefined) {
        return;
      }
      const started = yield* modifyState((current) => startWantedTabLoad(kind, current));
      if (started !== undefined) {
        yield* runLoad(started);
      }
    }),
    /** Loads the search shown again, if the window shows the tab. */
    reload: loadTab({ kind: "reload" }),
    /** The window shows the tab of the workspace on screen, or no longer does. */
    setShown: (accountId: string, workspaceId: string, shown: boolean) =>
      updateState((current) => withTabShown(kind, current, accountId, workspaceId, shown)),
  };
};
