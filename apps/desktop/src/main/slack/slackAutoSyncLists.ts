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
 * channels, then the synced ones, each saying which (`autoSync.state`).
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

export type AutoSyncList = PagedList<SlackChannel, AutoSyncFailure, null, null>;

/** Auto-sync's list in `SlackState`, read as a tab of one page. */
export const autoSyncTab: TabKind<SlackChannel, AutoSyncFailure, null, SlackAutoSyncList, null> = {
  get: (state) => state.autoSync,
  set: (state, autoSync) => ({ ...state, autoSync }),
  sameFilter: () => true,
  // One answer holds both lists, each at most `slackAutoSyncListMax`.
  pageSize: slackAutoSyncListMax * 2,
  reloadMaxSize: slackAutoSyncListMax * 2,
  emptyExtra: null,
  readPage: (page) => ({ rows: [...page.held, ...page.synced], nextCursor: null, extra: null }),
  failureRowId: (failure) => failure.slackChannelId,
};

/** The window's view of auto-sync's list, or `null` while it holds none. */
export const autoSyncForView = (list: AutoSyncList | undefined): SlackAutoSyncView | null =>
  list === undefined
    ? null
    : {
        status: list.status,
        refused: list.refused,
        held: list.rows.filter((row) => row.autoSync?.state === "held"),
        synced: list.rows.filter((row) => row.autoSync?.state === "synced"),
        deciding: list.saving,
        outdated: list.outdated.map((entry) => entry.id),
        failures: list.failures,
      };
