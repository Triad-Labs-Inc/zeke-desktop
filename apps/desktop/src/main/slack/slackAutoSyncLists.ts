import type {
  SlackAutoSyncAction,
  SlackAutoSyncList,
  SlackAutoSyncView,
  SlackChannel,
} from "@zeke/shared";
import { slackAutoSyncListMax } from "@zeke/shared/slackAutoSync";
import type { PagedList, TabKind } from "./slackPagedLists.ts";

/**
 * "Auto-sync new channels" as the main process holds it (Settings ›
 * Slack): the held channels and those auto-sync linked, one answer of
 * `GET …/slack/auto-sync` with no pages, held like a paged tab
 * (`slackPagedLists.ts` says the rules: only while the window shows it,
 * the window's ask kept until it can start, only the latest load counts,
 * a reload keeps what is shown until its answer). Its rows are the held
 * channels, and what else it holds (`extra`) the synced ones: a row's
 * decision is kept by its `id`, whichever list it is in.
 * `Slack` runs it (`slackAutoSyncActions.ts`).
 *
 * - A decision (link, create, dismiss, Undo) marks its row as being
 *   decided until the server answered, then leaves it outdated until a
 *   reload started after brings the list as it is now: a row moves only
 *   with the server's answer.
 * - A failure stays with its row until its next decision. Only a failure
 *   to reach the server offers Try again (`canRetry`); a refusal says why
 *   and the list loads again.
 */

export interface AutoSyncFailure {
  readonly slackChannelId: string;
  /** The Slack channel's name when it failed, for a row the reload takes away. */
  readonly channelName: string;
  readonly notice: string;
  readonly action: SlackAutoSyncAction;
  /** Whether sending the same action again can work: only when the server could not be reached. */
  readonly canRetry: boolean;
}

/** The synced channels, held beside the rows (the held channels). */
type Synced = ReadonlyArray<SlackChannel>;

export type AutoSyncList = PagedList<SlackChannel, AutoSyncFailure, Synced, null>;

/** Auto-sync's list in `SlackState`, read as a tab of one page. */
export const autoSyncTab: TabKind<SlackChannel, AutoSyncFailure, Synced, SlackAutoSyncList, null> =
  {
    get: (state) => state.autoSync,
    set: (state, autoSync) => ({ ...state, autoSync }),
    sameFilter: () => true,
    // Moot for a list of one page: they only decide a reload's `limit`,
    // which the list's request never sends. Set to what an answer can hold.
    pageSize: slackAutoSyncListMax,
    reloadMaxSize: slackAutoSyncListMax,
    emptyExtra: [],
    readPage: (page) => ({ rows: page.held, nextCursor: null, extra: page.synced }),
    failureRowId: (failure) => failure.slackChannelId,
  };

/** The window's view of auto-sync's list, or `null` while it holds none. */
export const autoSyncForView = (list: AutoSyncList | undefined): SlackAutoSyncView | null =>
  list === undefined
    ? null
    : {
        status: list.status,
        refused: list.refused,
        held: list.rows,
        synced: list.extra,
        deciding: list.saving,
        outdated: list.outdated.map((entry) => entry.id),
        failures: list.failures,
      };
