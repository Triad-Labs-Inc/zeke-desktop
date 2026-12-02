import type {
  SlackChannel,
  SlackChannelsPage,
  SlackChannelsView,
  SlackLinkRequest,
} from "@zeke/shared";
import { slackChannelsPageSize, slackChannelsReloadMaxSize } from "@zeke/shared/slackChannelLimits";
import { listForView, type PagedList, type TabKind } from "./slackPagedLists.ts";

/**
 * Settings › Slack › Channels as the main process holds it: a paged tab
 * (`slackPagedLists.ts` says its rules) of the Slack channels Zeke read,
 * whose rows' action is an owner's or admin's link or unlink. `Slack`
 * runs it (`slackChannelsActions.ts`).
 *
 * - A link or an unlink marks its row as being saved until the row as the
 *   server answered it is in place. An answer that does not carry it (an
 *   older server, a refusal, an unreachable server) leaves the row
 *   outdated until a reload started after brings it, however long that
 *   takes (a reload that fails keeps it so). The switch never shows its
 *   old position, pressable, meanwhile.
 * - A failure stays under its row until that row's next link or unlink.
 *   Only a failure to reach the server offers Try again (`canRetry`); a
 *   refusal that cannot succeed again (the channel linked by someone
 *   else, no longer there, made private) says why and the row loads again.
 *   An unlink refused because the link is already off counts as done.
 */

export interface LinkFailure {
  readonly slackChannelId: string;
  /** The Slack channel's name when it failed, for a row the reload takes away. */
  readonly channelName: string;
  readonly notice: string;
  readonly request: SlackLinkRequest;
  /** Whether sending the same request again can work: only when the server could not be reached. */
  readonly canRetry: boolean;
}

export type ChannelsList = PagedList<SlackChannel, LinkFailure, null, null>;

/** The Channels tab in `SlackState`, and how its pages read. */
export const channelsTab: TabKind<SlackChannel, LinkFailure, null, SlackChannelsPage, null> = {
  get: (state) => state.channels,
  set: (state, channels) => ({ ...state, channels }),
  // A search is its text alone.
  sameFilter: () => true,
  pageSize: slackChannelsPageSize,
  reloadMaxSize: slackChannelsReloadMaxSize,
  emptyExtra: null,
  readPage: (page) => ({ rows: page.channels, nextCursor: page.nextCursor, extra: null }),
  failureRowId: (failure) => failure.slackChannelId,
};

/** The window's view of the Channels tab, or `null` while it holds none. */
export const channelsForView = (channels: ChannelsList | undefined): SlackChannelsView | null =>
  channels === undefined
    ? null
    : {
        ...listForView(channels),
        channels: channels.rows,
        linking: channels.saving,
        outdated: channels.outdated.map((entry) => entry.id),
        linkFailures: channels.failures,
      };
