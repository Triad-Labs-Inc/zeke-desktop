import type {
  LiveNotice,
  SavedItem,
  SavedItemCounts,
  SavedItemsList,
  SavedItemStatus,
} from "@zeke/shared";
import { savedItemsMaxLimit, savedItemsPageSize } from "@zeke/shared/savedItemRules";
import { Predicate } from "effect";
import * as PagedList from "../workspaceLists/pagedList.ts";

/**
 * The selected workspace's saved messages, as pure functions
 * over one value: `SavedItems` holds it, runs the loads and the changes,
 * and calls these with what they answer. Loading, paging and starting over
 * are a paged list's (`pagedList.ts`); the tab (`status`) and the
 * Reminders switch are its query, and start it over, keeping the counts
 * for Home's Saved and the tabs.
 *
 * A change the person made shows at once from the server's answer: the
 * item takes its new place (or leaves a tab it no longer belongs to), and
 * the list is read again a moment later for the server's own order and
 * counts.
 */

/** What the list asks the server for: the tab, and the Reminders switch. */
export interface SavedItemsQuery {
  readonly status: SavedItemStatus;
  readonly remindersOnly: boolean;
}

export interface SavedItemsState extends PagedList.PagedList<SavedItem, string, SavedItemsQuery> {
  /** How many items each tab holds, and how many reminders are due, whatever the query. */
  readonly counts: SavedItemCounts;
}

/** A load to run: the first page (as many as shown), or the page after `before`. */
export type StartedSavedItemsLoad = PagedList.LoadOf<SavedItemsState>;

export const savedItemsPageSizes: PagedList.PageSizes = {
  pageSize: savedItemsPageSize,
  maxLimit: savedItemsMaxLimit,
};

export const noCounts: SavedItemCounts = { inProgress: 0, archived: 0, completed: 0, due: 0 };

/** The workspace `accountId` / `workspaceId`, on In progress, nothing loaded yet. */
export const savedItemsFor = (accountId: string, workspaceId: string): SavedItemsState => ({
  ...PagedList.pagedListFor<SavedItem, string, SavedItemsQuery>(accountId, workspaceId, {
    status: "in_progress",
    remindersOnly: false,
  }),
  counts: noCounts,
});

/** Whether `state` is the workspace `accountId` / `workspaceId`. */
export const isSavedItemsOf = PagedList.isListOf<SavedItemsState>;

const listPageOf = (page: SavedItemsList) => ({
  items: page.items,
  hasMore: page.nextCursor !== null,
  nextBefore: page.nextCursor,
});

/** The first page `load` answered, with the counts. Late answers change nothing. */
export const withFirstPage = (
  state: SavedItemsState,
  load: number,
  page: SavedItemsList,
): SavedItemsState => {
  const next = PagedList.withFirstPage(state, load, listPageOf(page));
  return next === state ? state : { ...next, counts: page.counts };
};

/** The older page `load` answered, after those shown, with the counts. */
export const withMorePage = (
  state: SavedItemsState,
  load: number,
  page: SavedItemsList,
): SavedItemsState => {
  const next = PagedList.withMorePage(state, load, listPageOf(page), (item) => item.id);
  return next === state ? state : { ...next, counts: page.counts };
};

/** Another tab: the list starts over on it. */
export const withStatus = (state: SavedItemsState, status: SavedItemStatus): SavedItemsState =>
  state.query.status === status
    ? state
    : PagedList.restartedWith(state, { ...state.query, status });

/** The Reminders switch: the list starts over with only items with a reminder, or all. */
export const withRemindersOnly = (
  state: SavedItemsState,
  remindersOnly: boolean,
): SavedItemsState =>
  state.query.remindersOnly === remindersOnly
    ? state
    : PagedList.restartedWith(state, { ...state.query, remindersOnly });

/** Whether `item` belongs in the list `query` shows. */
const belongs = (query: SavedItemsQuery, item: SavedItem) =>
  item.status === query.status && (!query.remindersOnly || item.remindAt !== null);

/**
 * The server answered `item` as it is now (a status or a reminder
 * changed): it stays in its place while it still belongs to the tab, and
 * leaves it otherwise; the counts move with a status change at once.
 */
export const withItemAnswered = (state: SavedItemsState, item: SavedItem): SavedItemsState => {
  const before = state.items.find((each) => each.id === item.id);
  const counts =
    before === undefined || before.status === item.status
      ? state.counts
      : withMoved(state.counts, before.status, item.status);
  const items = belongs(state.query, item)
    ? before === undefined
      ? state.items
      : state.items.map((each) => (each.id === item.id ? item : each))
    : state.items.filter((each) => each.id !== item.id);
  return { ...state, items, counts };
};

/** The item `savedItemId` is no longer saved: it leaves the list and its tab's count. */
export const withItemRemoved = (state: SavedItemsState, savedItemId: string): SavedItemsState => {
  const before = state.items.find((each) => each.id === savedItemId);
  if (before === undefined) {
    return state;
  }
  return {
    ...state,
    items: state.items.filter((each) => each.id !== savedItemId),
    counts: {
      ...state.counts,
      [countKey[before.status]]: Math.max(0, state.counts[countKey[before.status]] - 1),
      due: before.isDue ? Math.max(0, state.counts.due - 1) : state.counts.due,
    },
  };
};

/** The room said how many reminders are due now. */
export const withDueCount = (state: SavedItemsState, due: number): SavedItemsState =>
  state.counts.due === due ? state : { ...state, counts: { ...state.counts, due } };

const countKey: Readonly<Record<SavedItemStatus, "inProgress" | "archived" | "completed">> = {
  in_progress: "inProgress",
  archived: "archived",
  completed: "completed",
};

const withMoved = (counts: SavedItemCounts, from: SavedItemStatus, to: SavedItemStatus) => ({
  ...counts,
  [countKey[from]]: Math.max(0, counts[countKey[from]] - 1),
  [countKey[to]]: counts[countKey[to]] + 1,
});

/** Whether anything is saved, on any tab, or may be: the first load is not back yet. */
const mayHoldItems = ({ counts, status }: SavedItemsState) =>
  status === "loading" || counts.inProgress + counts.archived + counts.completed > 0;

/**
 * Whether a notice may change the list of `state`, or its counts, so it is
 * read again:
 *
 * - the person's saved items changed (here, on another device, or a
 *   reminder fired), and every catch-up after a connection opened (a notice
 *   may have been lost);
 * - their channels or the members changed, which may take a saved message
 *   away from them;
 * - with something saved, a message was edited or deleted, by someone or by
 *   its age. The notice does not say which, and the counts hold more than
 *   the items shown, so any channel's counts.
 *
 * A new message, a reaction or a Slack history copy, which only adds rows,
 * never does: a busy workspace does not read the list for nothing.
 */
export const noticeChangesSavedItems = (
  state: SavedItemsState,
  notice: LiveNotice | "caught-up",
) => {
  if (notice === "caught-up") {
    return true;
  }
  if (Predicate.isTagged(notice, "MessagesChanged")) {
    return notice.reactionOnly !== true && notice.copied !== true && mayHoldItems(state);
  }
  return (
    Predicate.isTagged(notice, "SavedItemsChanged") ||
    Predicate.isTagged(notice, "ChannelsChanged") ||
    Predicate.isTagged(notice, "MembersChanged")
  );
};
