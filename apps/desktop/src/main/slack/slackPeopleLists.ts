import type {
  MatchSlackPersonRequest,
  SlackMembersCounts,
  SlackPeoplePage,
  SlackPeopleShow,
  SlackPeopleView,
  SlackPerson,
} from "@zeke/shared";
import { slackPeoplePageSize, slackPeopleReloadMaxSize } from "@zeke/shared/slackPeopleLimits";
import type { SlackState } from "./slackLists.ts";
import { listForView, type PagedList, type TabKind, withTabList } from "./slackPagedLists.ts";

/**
 * Settings › Slack › Members and Apps as the main process holds them: one
 * paged tab (`slackPagedLists.ts` says its rules) of the people Zeke read
 * from Slack, whose search's filter is which of the two it is and, for
 * Members, its filter ({@link PeopleShow}): the window shows one at a
 * time, and a hidden tab's rows are dropped anyway, so switching is a new
 * search. Its rows' action is an owner's or admin's match, and its pages
 * also say who is matched and, on the Members tab, how many each filter
 * choice holds. `Slack` runs it (`slackPeopleActions.ts`). A match that
 * fails stays on its person's row with Try again, until that person's
 * next match.
 *
 * A server before tabs ignores them and answers every person: its pages
 * are held as they come, with no counts (the window then shows them as
 * Members, as 0.1.10 did, with no filter and no Apps tab).
 */

/** Which people the tab lists: the Members tab with its filter, or the Apps tab. */
export type PeopleShow = SlackPeopleShow;

export interface MatchFailure {
  readonly personId: string;
  readonly notice: string;
  readonly choice: MatchSlackPersonRequest;
}

/** What the People tab's pages say besides their rows. */
export interface PeopleExtra {
  readonly matchedUserIds: ReadonlyArray<string>;
  /** The Members tab's counts, from its first page; `null` when none said. */
  readonly counts: SlackMembersCounts | null;
}

export type PeopleList = PagedList<SlackPerson, MatchFailure, PeopleExtra, PeopleShow>;

/** The People tab in `SlackState`, and how its pages read. */
export const peopleTab: TabKind<
  SlackPerson,
  MatchFailure,
  PeopleExtra,
  SlackPeoplePage,
  PeopleShow
> = {
  get: (state) => state.people,
  set: (state, people) => ({ ...state, people }),
  sameFilter: (one, other) =>
    one.tab === "members"
      ? other.tab === "members" && one.filter === other.filter
      : other.tab === "apps",
  pageSize: slackPeoplePageSize,
  reloadMaxSize: slackPeopleReloadMaxSize,
  emptyExtra: { matchedUserIds: [], counts: null },
  readPage: (page, previous) => ({
    rows: page.people,
    nextCursor: page.nextCursor,
    // Only the first page counts; a next one keeps what it said.
    extra: {
      matchedUserIds: page.matchedUserIds,
      counts: page.counts ?? previous?.counts ?? null,
    },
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
    extra: {
      ...list.extra,
      matchedUserIds: answer.matchedUserIds ?? list.extra.matchedUserIds,
    },
  }));

/** The window's view of the People tab, or `null` while it holds none. */
export const peopleForView = (people: PeopleList | undefined): SlackPeopleView | null =>
  people === undefined
    ? null
    : {
        ...listForView(people),
        ...((people.load !== undefined && !people.load.more) || people.reloadWanted
          ? { refreshing: true }
          : {}),
        show: people.filter,
        counts: people.extra.counts,
        people: people.rows,
        matchedUserIds: people.extra.matchedUserIds,
        matching: people.saving,
        matchFailures: people.failures,
      };
