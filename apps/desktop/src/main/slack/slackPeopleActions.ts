import {
  type MatchSlackPersonRequest,
  MemberNotFound,
  SlackMatchTaken,
  SlackPersonNotFound,
} from "@zeke/shared";
import { Effect, Result } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { noticeFor, slackNotices } from "./slackNotices.ts";
import { makeTabLoads, type TabDeps } from "./slackPagedActions.ts";
import { withRowFailed, withRowSaving } from "./slackPagedLists.ts";
import { type PeopleShow, peopleTab, withPersonMatched } from "./slackPeopleLists.ts";

/**
 * The People tab's calls, for `Slack`: loading its pages, the window
 * saying whether it shows the tab, and an owner's or admin's choice for a
 * person. The rules are `slackPeopleLists.ts`'s; `Slack` hands its state
 * and the steps it shares with the connection's actions.
 */
export const makePeopleActions = (deps: TabDeps & { readonly server: ServerApi["Service"] }) => {
  const { server, updateState, sessionFor, afterRefusal } = deps;
  const loads = makeTabLoads(
    peopleTab,
    (load) =>
      server.listSlackPeople(load.token, load.workspaceId, {
        query: load.query,
        cursor: load.cursor,
        ...(load.limit === undefined ? {} : { limit: load.limit }),
        ...load.filter,
      }),
    "Slack's people",
    deps,
  );
  const loadPeople = loads.reload;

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
        withRowSaving(peopleTab, current, accountId, workspaceId, personId, true),
      );
      const answer = yield* server
        .matchSlackPerson(session.token, workspaceId, personId, choice)
        .pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        yield* updateState((current) =>
          withRowSaving(
            peopleTab,
            withPersonMatched(current, accountId, workspaceId, answer.success),
            accountId,
            workspaceId,
            personId,
            false,
          ),
        );
        if (answer.success.matchedUserIds === undefined) {
          // A server before the answer said who is matched: ask the list.
          yield* loadPeople;
        }
        return;
      }
      yield* Effect.logWarning(
        `Matching a Slack person failed: ${describeFailure(answer.failure)}`,
      );
      yield* updateState((current) =>
        withRowFailed(
          peopleTab,
          withRowSaving(peopleTab, current, accountId, workspaceId, personId, false),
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
        yield* loadPeople;
      }
    });

  return {
    /** Loads the first page of `show` (Members with a filter, or Apps) for `query` (empty for everyone). */
    searchPeople: (accountId: string, workspaceId: string, query: string, show: PeopleShow) =>
      loads.search(accountId, workspaceId, query, show),
    /** Loads the People tab's next page. */
    morePeople: loads.more,
    /** Starts the search the window asked for, if it could not start then and can now. */
    loadWanted: loads.loadWanted,
    /** Loads the search shown again, if the window shows the tab: for `Live`. */
    reloadPeople: loads.reload,
    /** The window shows the People tab of the workspace on screen, or no longer does. */
    setPeopleShown: loads.setShown,
    matchPerson,
  };
};
