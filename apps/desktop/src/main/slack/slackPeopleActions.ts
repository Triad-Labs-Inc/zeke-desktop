import {
  type MatchSlackPersonRequest,
  MemberNotFound,
  SlackMatchTaken,
  SlackPersonNotFound,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { Effect, Result } from "effect";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi, SlackCallFailure } from "../ServerApi.ts";
import type { SlackState } from "./slackLists.ts";
import { noticeFor, slackNotices } from "./slackNotices.ts";
import {
  finishPeopleLoad,
  type PeopleRequest,
  type StartedPeopleLoad,
  startPeopleLoad,
  withMatchFailed,
  withMatching,
  startWantedPeopleLoad,
  withPeopleShown,
  withPeopleWanted,
  withPersonMatched,
} from "./slackPeopleLists.ts";

/**
 * The People tab's calls, for `Slack`: loading its pages, the window
 * saying whether it shows the tab, and an owner's or admin's choice for a
 * person. The rules are `slackPeopleLists.ts`'s; `Slack` hands its state
 * and the steps it shares with the connection's actions.
 */
export const makePeopleActions = (deps: {
  readonly server: ServerApi["Service"];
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
}) => {
  const { server, getState, modifyState, updateState, sessionFor, afterRefusal } = deps;

  const runPeopleLoad = (load: StartedPeopleLoad): Effect.Effect<void> =>
    Effect.gen(function* () {
      const answer = yield* server
        .listSlackPeople(load.token, load.workspaceId, {
          query: load.query,
          cursor: load.cursor,
          ...(load.limit === undefined ? {} : { limit: load.limit }),
        })
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        const reloadNow = yield* modifyState((current) =>
          finishPeopleLoad(current, load.number, { kind: "page", page: answer.success }),
        );
        if (reloadNow) {
          yield* loadPeople({ kind: "reload" });
        }
        return;
      }
      yield* Effect.logWarning(`Loading Slack's people failed: ${describeFailure(answer.failure)}`);
      const latest = (yield* getState).people?.load?.number === load.number;
      const reloadNow = yield* modifyState((current) =>
        finishPeopleLoad(current, load.number, {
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
        yield* loadPeople({ kind: "reload" });
      }
    });

  const loadPeople = (request: PeopleRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      const started = yield* modifyState((current) => startPeopleLoad(current, request));
      if (started !== undefined) {
        yield* runPeopleLoad(started);
      }
    });

  /** Runs `request` for the workspace on screen through `accountId` only. */
  const onScreen = (accountId: string, workspaceId: string, request: PeopleRequest) =>
    Effect.gen(function* () {
      if ((yield* sessionFor(accountId, workspaceId)) !== undefined) {
        yield* loadPeople(request);
      }
    });

  const matchPerson = (
    accountId: string,
    workspaceId: string,
    personId: string,
    choice: MatchSlackPersonRequest,
  ) =>
    Effect.gen(function* () {
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      yield* updateState((current) =>
        withMatching(current, accountId, workspaceId, personId, true),
      );
      const answer = yield* server
        .matchSlackPerson(session.token, workspaceId, personId, choice)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* updateState((current) =>
          withMatching(
            withPersonMatched(current, accountId, workspaceId, answer.success),
            accountId,
            workspaceId,
            personId,
            false,
          ),
        );
        if (answer.success.matchedUserIds === undefined) {
          // A server before the answer said who is matched: ask the list.
          yield* loadPeople({ kind: "reload" });
        }
        return;
      }
      yield* Effect.logWarning(
        `Matching a Slack person failed: ${describeFailure(answer.failure)}`,
      );
      yield* updateState((current) =>
        withMatchFailed(
          withMatching(current, accountId, workspaceId, personId, false),
          accountId,
          workspaceId,
          {
            personId,
            notice: noticeFor(answer.failure, slackNotices.notAllowedPeople),
            choice,
          },
        ),
      );
      yield* afterRefusal(session, workspaceId, answer.failure);
      // The list is out of date: someone else matched or removed meanwhile.
      const failure = answer.failure;
      if (
        failure instanceof SlackPersonNotFound ||
        failure instanceof SlackMatchTaken ||
        failure instanceof MemberNotFound
      ) {
        yield* loadPeople({ kind: "reload" });
      }
    });

  return {
    /** Loads the People tab's first page for `query` (empty for everyone). */
    searchPeople: (accountId: string, workspaceId: string, query: string) =>
      // A search comes from the tab on screen, whatever order its report
      // and the search reached this process in.
      // The ask is kept, so it starts once it can if it cannot now.
      updateState((current) =>
        withPeopleShown(
          withPeopleWanted(current, accountId, workspaceId, query),
          accountId,
          workspaceId,
          true,
        ),
      ).pipe(Effect.andThen(onScreen(accountId, workspaceId, { kind: "search", query }))),
    /** Loads the People tab's next page. */
    morePeople: (accountId: string, workspaceId: string) =>
      onScreen(accountId, workspaceId, { kind: "more" }),
    /**
     * Starts the search the window asked for, if it could not start then
     * and can now: after every change of the target (its workspace on
     * screen, its token).
     */
    loadWanted: Effect.gen(function* () {
      // Most changes start nothing: no write, so the window is told nothing.
      if (startWantedPeopleLoad(yield* getState)[0] === undefined) {
        return;
      }
      const started = yield* modifyState(startWantedPeopleLoad);
      if (started !== undefined) {
        yield* runPeopleLoad(started);
      }
    }),
    /** Loads the search shown again, if the window shows the tab: for `Live`. */
    reloadPeople: loadPeople({ kind: "reload" }),
    /** The window shows the People tab of the workspace on screen, or no longer does. */
    setPeopleShown: (accountId: string, workspaceId: string, shown: boolean) =>
      updateState((current) => withPeopleShown(current, accountId, workspaceId, shown)),
    matchPerson,
  };
};
