import type {
  SlackChannel,
  SlackChannelsPage,
  SlackChannelsView,
  SlackLinkRequest,
  SlackStatus,
} from "@zeke/shared";
import { slackChannelsPageSize, slackChannelsReloadMaxSize } from "@zeke/shared/slackChannelLimits";
import { isOnScreen, type SlackState } from "./slackLists.ts";

/**
 * Settings › Slack › Channels as the main process holds it: the pages
 * loaded for one search, the links being saved and those that failed.
 * Plain values and pure functions over `SlackState` (`slackLists.ts`);
 * `Slack` runs them (`slackChannelsActions.ts`). The People tab's rules
 * (`slackPeopleLists.ts`), for the Slack channels:
 *
 * - Channels are held only while the window shows the Channels tab
 *   (`channelsShown`, which the window reports): hidden, they are
 *   dropped, and nothing reloads them. Another workspace starts without
 *   them.
 * - The window asks for the first page when it holds none, but that ask
 *   can start nothing (the workspace not on screen yet, its account not
 *   confirmed yet), and the window has no reason to ask again. So the ask
 *   is kept (`channelsWanted`) until the tab hides, and while it names
 *   the target, which has a token and holds no channels (no page, no load
 *   out, no failure), its search starts ({@link startWantedChannelsLoad},
 *   after every change of the target). A failure is held as
 *   `unreachable`, with Try again, so it never starts again by itself.
 * - One search at a time, page after page; a new search starts again from
 *   the first page, and only the latest load counts.
 * - A reload of the search shown (after a link or an unlink, `SlackChanged`,
 *   a live open or a passed check) keeps what is shown until its answer
 *   and asks for as many rows as are shown, so the pages loaded with Show
 *   more stay. It never cancels a Show more that is out: it waits for that
 *   page (`reloadWanted`), then runs.
 * - A link or an unlink marks its row as being saved (`linking`) until
 *   the server answers. One that fails stays under its row with Try again
 *   (`linkFailures`), until that row's next link or unlink.
 */

/** The Channels tab: the pages loaded for one search. */
export interface ChannelsState {
  readonly query: string;
  readonly status: SlackStatus;
  readonly rows: ReadonlyArray<SlackChannel>;
  readonly nextCursor: string | null;
  /** The load out, if any: its number, and whether it adds the next page. */
  readonly load: { readonly number: number; readonly more: boolean } | undefined;
  /** A reload asked for while a Show more was out: it runs once that page is in. */
  readonly reloadWanted: boolean;
  /** The last load was refused for the person's role. */
  readonly refused: boolean;
  /** The Slack channels (by `id`) whose link is being made or turned off. */
  readonly linking: ReadonlyArray<string>;
  /** The links and unlinks that failed, one per Slack channel, with the request to send again. */
  readonly linkFailures: ReadonlyArray<LinkFailure>;
}

export interface LinkFailure {
  readonly slackChannelId: string;
  readonly notice: string;
  readonly request: SlackLinkRequest;
}

/** The Channels tab the window shows, and the search in its box, as it last asked. */
export interface ChannelsWish {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly query: string;
}

/** A load of the Channels tab to run. */
export interface StartedChannelsLoad {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly number: number;
  readonly query: string;
  readonly cursor: string | null;
  /** More than a page: a reload of the rows shown. */
  readonly limit: number | undefined;
}

export type ChannelsRequest =
  | { readonly kind: "search"; readonly query: string }
  | { readonly kind: "reload" }
  | { readonly kind: "more" };

/**
 * The window shows the Channels tab of the target (`shown`), or no longer
 * does: then its channels are dropped, a load out is forgotten, and so is
 * its ask (`channelsWanted`), on screen or not.
 */
export const withChannelsShown = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  shown: boolean,
): SlackState => {
  const wish = state.channelsWanted;
  const forgotten =
    !shown && wish?.accountId === accountId && wish.workspaceId === workspaceId
      ? { ...state, channelsWanted: undefined }
      : state;
  if (!isOnScreen(forgotten, accountId, workspaceId)) {
    return forgotten;
  }
  return shown
    ? { ...forgotten, channelsShown: true }
    : { ...forgotten, channelsShown: false, channels: undefined };
};

/** The window asks for the first page of `query` in the Channels tab of `workspaceId` through `accountId`. */
export const withChannelsWanted = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  query: string,
): SlackState => ({ ...state, channelsWanted: { accountId, workspaceId, query } });

/**
 * Starts the search the window asked for (`channelsWanted`), if it names
 * the target, which has a token, and nothing is held for the tab (no page,
 * no load out, no failure): see the rules at the top.
 */
export const startWantedChannelsLoad = (
  state: SlackState,
): readonly [StartedChannelsLoad | undefined, SlackState] => {
  const wish = state.channelsWanted;
  if (
    wish === undefined ||
    state.channels !== undefined ||
    state.target?.token === undefined ||
    !isOnScreen(state, wish.accountId, wish.workspaceId)
  ) {
    return [undefined, state];
  }
  return startChannelsLoad(
    { ...state, channelsShown: true },
    { kind: "search", query: wish.query },
  );
};

/**
 * Starts a load of the Channels tab, if the target has a token and the
 * window shows the tab, as `startPeopleLoad` does for the People tab:
 *
 * - `search`: the first page of `query`. A new search shows nothing until
 *   its answer; the same one again keeps what is shown, as a reload does.
 * - `reload`: the search shown again, asking for as many rows as are shown
 *   (at most `slackChannelsReloadMaxSize`), so the pages loaded with Show
 *   more stay. While a Show more is out it waits for it (`reloadWanted`).
 *   Nothing when no search is shown.
 * - `more`: the next page of the search shown, if there is one and no
 *   load is out.
 */
export const startChannelsLoad = (
  state: SlackState,
  request: ChannelsRequest,
): readonly [StartedChannelsLoad | undefined, SlackState] => {
  const { target, channels } = state;
  if (target === undefined || target.token === undefined || !state.channelsShown) {
    return [undefined, state];
  }
  const token = target.token;
  const number = state.lastChannelsLoad + 1;
  const started = (query: string, cursor: string | null, limit?: number) => ({
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    token,
    number,
    query,
    cursor,
    limit,
  });
  if (request.kind === "more") {
    if (channels === undefined || channels.nextCursor === null || channels.load !== undefined) {
      return [undefined, state];
    }
    return [
      started(channels.query, channels.nextCursor),
      {
        ...state,
        lastChannelsLoad: number,
        channels: { ...channels, load: { number, more: true } },
      },
    ];
  }
  if (request.kind === "reload" && channels === undefined) {
    return [undefined, state];
  }
  const query = request.kind === "search" ? request.query : (channels?.query ?? "");
  const same = channels !== undefined && channels.query === query;
  if (same && channels.load?.more === true) {
    return [undefined, { ...state, channels: { ...channels, reloadWanted: true } }];
  }
  const shown = same ? channels.rows.length : 0;
  return [
    started(
      query,
      null,
      shown > slackChannelsPageSize ? Math.min(shown, slackChannelsReloadMaxSize) : undefined,
    ),
    {
      ...state,
      lastChannelsLoad: number,
      channels: {
        query,
        status: same ? channels.status : "loading",
        rows: same ? channels.rows : [],
        nextCursor: same ? channels.nextCursor : null,
        load: { number, more: false },
        reloadWanted: false,
        refused: same ? channels.refused : false,
        linking: channels?.linking ?? [],
        linkFailures: channels?.linkFailures ?? [],
      },
    },
  ];
};

/**
 * Records the answer of Channels load `number`, if it is still the latest:
 * a first page replaces the rows, the next page adds its own. A failure
 * keeps the rows and says `unreachable`, or `refused` for the person's
 * role. Answers whether a reload waited for this page and should run now.
 */
export const finishChannelsLoad = (
  state: SlackState,
  number: number,
  answer:
    | { readonly kind: "page"; readonly page: SlackChannelsPage }
    | { readonly kind: "failed"; readonly refused: boolean },
): readonly [boolean, SlackState] => {
  const { channels } = state;
  if (channels === undefined || channels.load?.number !== number) {
    return [false, state];
  }
  const reloadNow = channels.load.more && channels.reloadWanted;
  if (answer.kind === "failed") {
    return [
      reloadNow,
      {
        ...state,
        channels: {
          ...channels,
          status: "unreachable",
          refused: answer.refused,
          load: undefined,
          reloadWanted: false,
        },
      },
    ];
  }
  const { page } = answer;
  const known = new Set(channels.load.more ? channels.rows.map((row) => row.id) : []);
  return [
    reloadNow,
    {
      ...state,
      channels: {
        ...channels,
        status: "loaded",
        refused: false,
        rows: channels.load.more
          ? [...channels.rows, ...page.channels.filter((row) => !known.has(row.id))]
          : page.channels,
        nextCursor: page.nextCursor,
        load: undefined,
        reloadWanted: false,
      },
    },
  ];
};

/**
 * Marks the link of Slack channel `slackChannelId` as being saved (its
 * earlier failure goes), or saved (`saving` false), on the target
 * `workspaceId` through `accountId`.
 */
export const withLinking = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  slackChannelId: string,
  saving: boolean,
): SlackState => {
  const { channels } = state;
  if (channels === undefined || !isOnScreen(state, accountId, workspaceId)) {
    return state;
  }
  const others = channels.linking.filter((id) => id !== slackChannelId);
  return {
    ...state,
    channels: {
      ...channels,
      linking: saving ? [...others, slackChannelId] : others,
      linkFailures: saving
        ? channels.linkFailures.filter((failure) => failure.slackChannelId !== slackChannelId)
        : channels.linkFailures,
    },
  };
};

/** A link or an unlink failed: its row says why, with Try again. */
export const withLinkFailed = (
  state: SlackState,
  accountId: string,
  workspaceId: string,
  failure: LinkFailure,
): SlackState => {
  const { channels } = state;
  if (channels === undefined || !isOnScreen(state, accountId, workspaceId)) {
    return state;
  }
  return {
    ...state,
    channels: {
      ...channels,
      linkFailures: [
        ...channels.linkFailures.filter((each) => each.slackChannelId !== failure.slackChannelId),
        failure,
      ],
    },
  };
};

/** The window's view of the Channels tab, or `null` while it holds none. */
export const channelsForView = (channels: ChannelsState | undefined): SlackChannelsView | null =>
  channels === undefined
    ? null
    : {
        query: channels.query,
        status: channels.status,
        channels: channels.rows,
        hasMore: channels.nextCursor !== null,
        loadingMore: channels.load?.more === true,
        linking: channels.linking,
        refused: channels.refused,
        linkFailures: channels.linkFailures,
      };
