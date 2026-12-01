import type {
  MatchSlackPersonRequest,
  SlackPeoplePage,
  SlackPeopleView,
  SlackPerson,
} from "@zeke/shared";
import { slackPeoplePageSize, slackPeopleReloadMaxSize } from "@zeke/shared/slackPeopleLimits";
import type { SlackState } from "./slackLists.ts";
import { listForView, type PagedList, type TabKind, withTabList } from "./slackPagedLists.ts";

/**
 * Settings › Slack › People as the main process holds it: a paged tab
 * (`slackPagedLists.ts` says its rules) of the people Zeke read from
 * Slack, whose rows' action is an owner's or admin's match, and whose
 * pages also say who is matched. `Slack` runs it (`slackPeopleActions.ts`).
 * A match that fails stays on its person's row with Try again, until that
 * person's next match.
 */

export interface MatchFailure {
  readonly personId: string;
  readonly notice: string;
  readonly choice: MatchSlackPersonRequest;
}

/** What the People tab's pages say besides their rows. */
export interface PeopleExtra {
  readonly matchedUserIds: ReadonlyArray<string>;
}

export type PeopleList = PagedList<SlackPerson, MatchFailure, PeopleExtra>;

/** The People tab in `SlackState`, and how its pages read. */
export const peopleTab: TabKind<SlackPerson, MatchFailure, PeopleExtra, SlackPeoplePage> = {
  get: (state) => state.people,
  set: (state, people) => ({ ...state, people }),
  pageSize: slackPeoplePageSize,
  reloadMaxSize: slackPeopleReloadMaxSize,
  emptyExtra: { matchedUserIds: [] },
  readPage: (page) => ({
    rows: page.people,
    nextCursor: page.nextCursor,
    extra: { matchedUserIds: page.matchedUserIds },
  }),
  failureRowId: (failure) => failure.personId,
};

/**
 * Puts a match's answer in place, if the target is still `workspaceId`
 * through `accountId` (as `withConnection` asks): the person's row, and
 * who is matched as the server answered (a member the choice took the
 * person from may be matched to someone else at once, which no patch of
 * the list here could know). An answer without it (a server before it)
 * keeps the list, and the caller loads the people again.
 */
export const withPersonMatched = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  answer: {
    readonly person: SlackPerson;
    readonly matchedUserIds?: ReadonlyArray<string> | undefined;
  },
): SlackState =>
  withTabList(peopleTab, state, accountId, workspaceId, (list) => ({
    ...list,
    rows: list.rows.map((row) => (row.id === answer.person.id ? answer.person : row)),
    extra: { matchedUserIds: answer.matchedUserIds ?? list.extra.matchedUserIds },
  }));

/** The window's view of the People tab, or `null` while it holds none. */
export const peopleForView = (people: PeopleList | undefined): SlackPeopleView | null =>
  people === undefined
    ? null
    : {
        ...listForView(people),
        people: people.rows,
        matchedUserIds: people.extra.matchedUserIds,
        matching: people.saving,
        matchFailures: people.failures,
      };
