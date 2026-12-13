import type { MobileBuild } from "@zeke/shared/desktopSignIn";
import { slackChannelsPageSize, slackChannelsReloadMaxSize } from "@zeke/shared/slackChannelLimits";
import { canManageSlack, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import type { ApiFailure, ApiResult, SlackLinkTarget } from "../lib/apiClient.ts";
import { readSlackSchemeLink, type SlackFinishCode } from "../lib/deepLinks.ts";
import { slackFailureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import { appBuildOf, type OpenAuthSession } from "../lib/signIn.ts";
import {
  checkSlackCallback,
  slackAttemptLifetimeMs,
  type SlackAttempt,
  slackCallbackSentences,
  slackAbilitiesOf,
  slackRedirectUrl,
  withSlackRow,
} from "../lib/slackModel.ts";
import type {
  SlackChannel,
  SlackConnection,
  SlackDmLinkUpdated,
  SlackLinkChoice,
  WorkspaceRole,
} from "../lib/wire.ts";
import {
  busyProblem,
  type ManagementServices,
  notAllowedProblem,
  noteFailure,
  sameWorkspace,
} from "./managementServices.ts";
import {
  type ActionResult,
  sameBinding,
  switchedProblem,
  type WorkspaceBinding,
} from "./workspaceController.ts";

/**
 * Zeke Sync for the workspace on screen: its Slack connection, the
 * person's own Slack account and DM sync, and the Slack channels with
 * their links. It lives beside the session (not one screen) so a Slack
 * callback that reaches the app through a link (`receiveLink`) finds the
 * attempt it belongs to; it loads only while a screen shows it (`open`).
 *
 * Connecting the person's own account: the server answers Slack's address
 * and the attempt's id; the address opens in an `ASWebAuthenticationSession`
 * that hands back `<scheme>://slack#code=…&attempt=…`, or the link reaches
 * the app later (`receiveLink`). A code is sent only for an attempt this
 * run started, within its lifetime, with the account and workspace that
 * started it still on screen (`checkSlackCallback`), and once. Codes stay
 * in memory, never in a snapshot, the cache or a log.
 *
 * Every load and write is checked against the binding it started in; a
 * write's answer grows the versions, so a load that started before it never
 * paints over it.
 */

export interface SlackServices extends ManagementServices {
  readonly openAuthSession: OpenAuthSession;
  readonly build: MobileBuild;
  /** This build's link scheme, one of `mobileLinkScheme`. */
  readonly scheme: string;
}

export type SlackWrite =
  | "disconnect"
  | "dm-start"
  | "dm-stop"
  | "dm-channel-stop"
  | "dm-channel-resume"
  | "refresh"
  | "link"
  | "unlink";

export type SlackConnectPhase = "idle" | "starting" | "browser" | "finishing";

export interface SlackChannelsView {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly query: string;
  readonly rows: ReadonlyArray<SlackChannel>;
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  readonly problem: string | null;
}

export interface SlackSnapshot {
  /** `idle` while unbound or not shown and never loaded. */
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly connection: SlackConnection | null;
  /** Why the connection could not load. */
  readonly problem: string | null;
  /** What the last action or callback said, until dismissed or the next one. */
  readonly notice: string | null;
  readonly connecting: SlackConnectPhase;
  readonly busy: SlackWrite | null;
  /** The Slack channel row a link or unlink is on its way for. */
  readonly busyRowId: string | null;
  /** The person asked for DM sync while their Slack account lacks the DM scopes. */
  readonly needsDmPermission: boolean;
  readonly channels: SlackChannelsView;
}

const idleChannels: SlackChannelsView = {
  status: "idle",
  query: "",
  rows: [],
  nextCursor: null,
  loadingMore: false,
  problem: null,
};

const initialSnapshot: SlackSnapshot = {
  status: "idle",
  connection: null,
  problem: null,
  notice: null,
  connecting: "idle",
  busy: null,
  busyRowId: null,
  needsDmPermission: false,
  channels: idleChannels,
};

const closedSession = { type: "closed" } as const;

const dmSyncOffProblem = "An admin turned off direct message sync for this workspace.";

const unreadableReturnProblem = "Zeke couldn't read Slack's answer. Connect again.";

const closedBrowserProblem = "Slack closed before connecting.";

const spentProblem = "That Slack link was already used.";

const linkNotFoundProblem = "Couldn't find this channel's link. Open Zeke Sync to stop syncing it.";

/** How many pages of a search Stop syncing reads looking for a channel's link. */
const unlinkSearchMaxPages = slackChannelsReloadMaxSize / slackChannelsPageSize;

export const createSlackController = (services: SlackServices) => {
  const { api, workspace } = services;
  let snapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  /** Grows with every rebind to another place: an answer from before it is dropped. */
  let generation = 0;
  /** Grows with every connection load and every write that answers one. */
  let connectionVersion = 0;
  /** Grows with every channel search, page and link answer. */
  let channelsVersion = 0;
  let channelsAbort: AbortController | null = null;
  /** How many screens show Zeke Sync now. */
  let shown = 0;
  /** How many of them show the Slack channels; the others need only the connection. */
  let channelsShown = 0;
  let detach: (() => void) | null = null;
  /** The connections this run started and has not finished, by attempt id. */
  const attempts = new Map<string, SlackAttempt>();
  /** Attempts already finished or refused: a second delivery of their link is quiet. */
  const spent = new Set<string>();
  const listeners = new Set<() => void>();

  const update = (change: Partial<SlackSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const updateChannels = (change: Partial<SlackChannelsView>) => {
    update({ channels: { ...snapshot.channels, ...change } });
  };

  const current = (started: number) => (started === generation ? binding : null);

  const connectingNow = () => snapshot.connecting;

  const role = (): WorkspaceRole | null => services.workspaceRole();

  const mayManage = () => slackAbilitiesOf(role(), snapshot.connection).manage;

  /** Stopping a link is allowed even when Slack is disconnected or still loading. */
  const mayUnlink = () => {
    const viewer = role();
    return viewer !== null && canManageSlack(viewer);
  };

  const fail = (bound: WorkspaceBinding, failure: ApiFailure) => {
    noteFailure(services, bound, failure);
    return slackFailureSentence(failure);
  };

  const pruneAttempts = () => {
    const now = services.now();
    for (const [attemptId, attempt] of attempts) {
      if (now - attempt.startedAt > slackAttemptLifetimeMs) {
        attempts.delete(attemptId);
      }
    }
  };

  /** Sets the connection a write or a finish answered: any load in flight is older. */
  const takeConnection = (connection: SlackConnection) => {
    connectionVersion += 1;
    const hadWorkspace = (snapshot.connection?.workspace ?? null) !== null;
    update({ status: "ready", connection, problem: null });
    if (!hadWorkspace || snapshot.channels.status === "idle") {
      void loadChannels(snapshot.channels.query);
    }
  };

  const loadChannels = async (query: string) => {
    const bound = binding;
    const viewer = role();
    channelsAbort?.abort();
    channelsAbort = null;
    if (
      bound === null ||
      channelsShown === 0 ||
      viewer === null ||
      !canSeeSlackPeople(viewer) ||
      snapshot.connection === null ||
      snapshot.connection.workspace === null
    ) {
      updateChannels({ ...idleChannels, query });
      return;
    }
    channelsVersion += 1;
    const serial = channelsVersion;
    const started = generation;
    const controller = new AbortController();
    channelsAbort = controller;
    const queryChanged = query !== snapshot.channels.query;
    updateChannels({
      status: !queryChanged && snapshot.channels.status === "ready" ? "ready" : "loading",
      query,
      ...(queryChanged ? { rows: [], nextCursor: null } : {}),
      problem: null,
      loadingMore: false,
    });
    const result = await api.listSlackChannels(
      bound.token,
      bound.workspaceId,
      { query },
      controller.signal,
    );
    if (channelsAbort === controller) {
      channelsAbort = null;
    }
    if (current(started) === null || serial !== channelsVersion) {
      return;
    }
    if (!result.ok) {
      updateChannels({ status: "error", problem: fail(bound, result.error) });
      return;
    }
    updateChannels({
      status: "ready",
      rows: result.value.channels,
      nextCursor: result.value.nextCursor,
      problem: null,
    });
  };

  /** Loads the connection, then the channels unless `withChannels` is false and they are loaded. */
  const load = async (withChannels = true) => {
    const bound = binding;
    if (bound === null || shown === 0) {
      return;
    }
    connectionVersion += 1;
    const serial = connectionVersion;
    const started = generation;
    update({ status: snapshot.status === "ready" ? "ready" : "loading", problem: null });
    const result = await api.getSlackConnection(bound.token, bound.workspaceId);
    if (current(started) === null || serial !== connectionVersion) {
      return;
    }
    if (!result.ok) {
      update({ status: "error", problem: fail(bound, result.error) });
      return;
    }
    update({ status: "ready", connection: result.value, problem: null });
    if (result.value.dmSync?.hasScopes === true && snapshot.needsDmPermission) {
      update({ needsDmPermission: false });
    }
    if (withChannels || snapshot.channels.status === "idle") {
      void loadChannels(snapshot.channels.query);
    }
  };

  /**
   * The row a link or unlink answered. Any search or page in flight is
   * older and dropped, so a first-page load or search in flight starts
   * again rather than staying stuck or showing stale rows, and a page
   * loading on stops.
   */
  const takeRow = (rowId: string, row: SlackChannel | null | undefined) => {
    const firstPageInFlight = channelsAbort !== null;
    channelsAbort?.abort();
    channelsAbort = null;
    channelsVersion += 1;
    if (row === undefined || snapshot.channels.status === "loading" || firstPageInFlight) {
      void loadChannels(snapshot.channels.query);
      return;
    }
    updateChannels({ rows: withSlackRow(snapshot.channels.rows, rowId, row), loadingMore: false });
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const keep = sameWorkspace(binding, next);
    binding = next;
    if (keep) {
      return;
    }
    generation += 1;
    channelsAbort?.abort();
    channelsAbort = null;
    // Attempts stay: a late callback is then refused for its place
    // (`checkSlackCallback`), never sent with another binding.
    snapshot = initialSnapshot;
    update({});
    void load();
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] !== "SlackChanged" || shown === 0 || binding === null) {
      return;
    }
    void load(notice.linksChanged !== false);
  };

  /** One write at a time, checked against the binding it started in. */
  const write = <A>(
    kind: SlackWrite,
    rowId: string | null,
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A, bound: WorkspaceBinding) => void,
    onFailure?: (failure: ApiFailure) => void,
    options?: { readonly recordNotice?: boolean },
  ): Promise<ActionResult<A>> => {
    const bound = binding;
    if (bound === null) {
      return Promise.resolve({ ok: false, problem: switchedProblem });
    }
    if (snapshot.busy !== null) {
      return Promise.resolve({ ok: false, problem: busyProblem });
    }
    const recordNotice = options?.recordNotice !== false;
    update(
      recordNotice
        ? { busy: kind, busyRowId: rowId, notice: null }
        : { busy: kind, busyRowId: rowId },
    );
    return finishWrite(bound, generation, send, apply, onFailure, recordNotice);
  };

  /** The rest of a write, once it holds `busy`. */
  const finishWrite = async <A>(
    bound: WorkspaceBinding,
    started: number,
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A, bound: WorkspaceBinding) => void,
    onFailure?: (failure: ApiFailure) => void,
    recordNotice = true,
  ): Promise<ActionResult<A>> => {
    const result = await send(bound);
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    update({ busy: null, busyRowId: null });
    if (!result.ok) {
      const problem = fail(bound, result.error);
      if (recordNotice) {
        update({ notice: problem });
      }
      onFailure?.(result.error);
      return { ok: false, problem };
    }
    apply(result.value, bound);
    return { ok: true, value: result.value };
  };

  const refused = { ok: false, problem: notAllowedProblem } as const;

  /** Sends a checked code once, and takes the connection it answers. */
  const finish = async (
    attempt: SlackAttempt,
    code: string,
    bound: WorkspaceBinding,
  ): Promise<ActionResult<null>> => {
    attempts.delete(attempt.attemptId);
    spent.add(attempt.attemptId);
    const started = generation;
    update({ connecting: "finishing", notice: null });
    const result = await api.finishSlackConnect(bound.token, code);
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    update({ connecting: "idle" });
    if (!result.ok) {
      const problem = fail(bound, result.error);
      update({ notice: problem });
      return { ok: false, problem };
    }
    if (result.value.workspaceId !== bound.workspaceId) {
      // Never shown on another workspace's screen; the server's answer is the truth.
      void load();
      return { ok: true, value: null };
    }
    takeConnection(result.value.connection);
    if (attempt.dms && result.value.connection.dmSync?.hasScopes === true) {
      update({ needsDmPermission: false });
    }
    return { ok: true, value: null };
  };

  /** A finish code from the browser or a link: checked, then sent, or refused with why. */
  const receiveCode = async (code: SlackFinishCode): Promise<ActionResult<null>> => {
    const attemptId = code.attemptId;
    if (attemptId !== undefined && spent.has(attemptId)) {
      return { ok: false, problem: spentProblem };
    }
    // Looked up before pruning, so a late code hears it took too long, not that it is unknown.
    const attempt = attemptId === undefined ? undefined : attempts.get(attemptId);
    pruneAttempts();
    const bound = binding;
    const check = checkSlackCallback({ attempt, binding: bound, now: services.now() });
    if (!check.ok || bound === null) {
      if (attemptId !== undefined) {
        attempts.delete(attemptId);
        spent.add(attemptId);
      }
      if (snapshot.connecting === "browser" && attempts.size === 0) {
        update({ connecting: "idle" });
      }
      const problem = slackCallbackSentences[check.ok ? "other-place" : check.reason];
      update({ notice: problem });
      return { ok: false, problem };
    }
    return finish(check.attempt, code.code, bound);
  };

  /** `askingDmPermission`: DM sync asked for this, so the screen says why once it starts. */
  const connectOwn = async (
    dms: boolean,
    askingDmPermission = false,
  ): Promise<ActionResult<null>> => {
    const bound = binding;
    const viewer = role();
    if (bound === null) {
      return { ok: false, problem: switchedProblem };
    }
    const connection = snapshot.connection;
    if (
      viewer === null ||
      connection === null ||
      !connection.available ||
      connection.workspace?.status !== "connected"
    ) {
      return { ok: false, problem: "Slack is not connected to this workspace yet." };
    }
    if (snapshot.connecting !== "idle" || snapshot.busy !== null) {
      return { ok: false, problem: busyProblem };
    }
    const started = generation;
    update({
      connecting: "starting",
      notice: null,
      ...(askingDmPermission ? { needsDmPermission: true } : {}),
    });
    const result = await api.startSlackConnect(bound.token, bound.workspaceId, {
      purpose: "own",
      desktopBuild: appBuildOf(services.build),
      dms,
    });
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      const problem = fail(bound, result.error);
      update({ connecting: "idle", notice: problem });
      return { ok: false, problem };
    }
    const { attemptId, authorizeUrl } = result.value;
    attempts.set(attemptId, {
      attemptId,
      accountId: bound.accountId,
      workspaceId: bound.workspaceId,
      startedAt: services.now(),
      dms,
    });
    update({ connecting: "browser" });
    const outcome = await services
      .openAuthSession(authorizeUrl, slackRedirectUrl(services.build))
      .catch(() => closedSession);
    if (outcome.type === "returned") {
      const code = readSlackSchemeLink(outcome.url, services.scheme);
      if (code === undefined) {
        if (current(started) !== null) {
          update({ connecting: "idle", notice: unreadableReturnProblem });
        }
        return { ok: false, problem: unreadableReturnProblem };
      }
      const finished = await receiveCode(code);
      // A code sent nowhere (already used) leaves the button waiting otherwise.
      // Read through a call: TypeScript would keep the narrowing from before the await.
      if (current(started) !== null && connectingNow() === "browser") {
        update({ connecting: "idle" });
      }
      return finished;
    }
    // Closed without a code: a link may still bring it (the attempt waits
    // out its lifetime), or the person starts again.
    if (current(started) !== null && connectingNow() === "browser") {
      update({ connecting: "idle" });
    }
    return { ok: false, problem: closedBrowserProblem };
  };

  /**
   * The Slack channel row linked to the Zeke channel `channelId`, searching
   * by `slackChannelName` page by page; `null` when no page read has it.
   */
  const findLinkedRow = async (
    bound: WorkspaceBinding,
    started: number,
    channelId: string,
    slackChannelName: string,
  ): Promise<ApiResult<SlackChannel | null>> => {
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < unlinkSearchMaxPages; pageIndex += 1) {
      if (current(started) === null) {
        return { ok: true, value: null };
      }
      const found = await api.listSlackChannels(bound.token, bound.workspaceId, {
        query: slackChannelName,
        ...(cursor === null ? {} : { cursor }),
      });
      if (!found.ok) {
        return found;
      }
      const row = found.value.channels.find((item) => item.link?.channel?.id === channelId);
      if (row !== undefined) {
        return { ok: true, value: row };
      }
      cursor = found.value.nextCursor;
      if (cursor === null) {
        break;
      }
    }
    return { ok: true, value: null };
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Binds with the workspace from now on. */
    start: () => {
      if (detach === null) {
        detach = workspace.attach({ bind, heard, liveStatus: () => undefined });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      binding = null;
      generation += 1;
      channelsAbort?.abort();
      channelsAbort = null;
      attempts.clear();
      spent.clear();
      snapshot = initialSnapshot;
      update({});
    },

    /**
     * A screen shows Zeke Sync: loads it, with the Slack channels unless
     * `channels` is false (a channel's details needs only the connection).
     * The answer lets it go.
     */
    open: (options: { readonly channels?: boolean } = {}) => {
      const withChannels = options.channels !== false;
      shown += 1;
      if (withChannels) {
        channelsShown += 1;
      }
      if (shown === 1) {
        void load();
      } else if (
        withChannels &&
        channelsShown === 1 &&
        snapshot.status === "ready" &&
        snapshot.channels.status === "idle"
      ) {
        void loadChannels(snapshot.channels.query);
      }
      let closed = false;
      return () => {
        if (closed) {
          return;
        }
        closed = true;
        shown = Math.max(0, shown - 1);
        if (withChannels) {
          channelsShown = Math.max(0, channelsShown - 1);
        }
        if (channelsShown === 0) {
          channelsAbort?.abort();
          channelsAbort = null;
        }
      };
    },

    /** Loads the connection and the channels again, as pulling down does. */
    reload: () => load(),

    /** The person's role arrived or changed: loads the channels it held back. */
    roleChanged: (known: WorkspaceRole | null) => {
      if (known !== null && channelsShown > 0 && snapshot.channels.status === "idle") {
        void loadChannels(snapshot.channels.query);
      }
    },

    dismissNotice: () => {
      update({ notice: null });
    },

    /** A `<scheme>://slack` link reached the app (`SessionController.receiveLink`). */
    receiveLink: (code: SlackFinishCode) => receiveCode(code),

    /** Connects the person's own Slack account in the browser; `dms` also asks for DM scopes. */
    connectOwn: (options: { readonly dms?: boolean } = {}): Promise<ActionResult<null>> =>
      connectOwn(options.dms === true),

    /** Disconnects the person's own Slack account here, removing their DM copies if asked. */
    disconnectOwn: (removeCopies = false): Promise<ActionResult<SlackConnection>> =>
      write(
        "disconnect",
        null,
        (bound) => api.disconnectSlackAccount(bound.token, bound.workspaceId, { removeCopies }),
        (connection) => {
          update({ needsDmPermission: false });
          takeConnection(connection);
        },
      ),

    /**
     * Turns the person's own DM sync on. Without the DM scopes it connects
     * their account again asking for them, which turns DM sync on as it
     * finishes. Strictly the person's own: nothing here acts for anyone else.
     */
    startDmSync: async (): Promise<ActionResult<unknown>> => {
      const connection = snapshot.connection;
      if (connection?.account?.status !== "connected") {
        return { ok: false, problem: "Connect your Slack account first." };
      }
      if (connection.workspace?.dmSync?.allowed === false) {
        return { ok: false, problem: dmSyncOffProblem };
      }
      if (connection.dmSync?.hasScopes !== true) {
        return connectOwn(true, true);
      }
      return write(
        "dm-start",
        null,
        (bound) => api.startSlackDmSync(bound.token, bound.workspaceId),
        (next) => takeConnection(next),
        (failure) => {
          if (failure.kind === "refused" && failure.tag === "SlackDmScopesMissing") {
            update({ needsDmPermission: true });
          }
        },
      );
    },

    /** Turns the person's own DM sync off, keeping the copies unless asked. */
    stopDmSync: (removeCopies: boolean): Promise<ActionResult<SlackConnection>> =>
      write(
        "dm-stop",
        null,
        (bound) => api.stopSlackDmSync(bound.token, bound.workspaceId, removeCopies),
        (next) => takeConnection(next),
      ),

    /** Stops Slack sync for a single DM conversation (keeping its history in Zeke). */
    stopChannelDmSync: (channelId: string): Promise<ActionResult<SlackDmLinkUpdated>> =>
      write(
        "dm-channel-stop",
        channelId,
        (bound) => api.stopChannelSlackDmSync(bound.token, bound.workspaceId, channelId),
        () => {},
        undefined,
        { recordNotice: false },
      ),

    /** Resumes Slack sync for a single DM conversation previously stopped by this member. */
    resumeChannelDmSync: (channelId: string): Promise<ActionResult<SlackDmLinkUpdated>> =>
      write(
        "dm-channel-resume",
        channelId,
        (bound) => api.resumeChannelSlackDmSync(bound.token, bound.workspaceId, channelId),
        () => {},
        undefined,
        { recordNotice: false },
      ),

    /** Reads the people and channels from Slack again (owners and admins). */
    refreshFromSlack: (): Promise<ActionResult<SlackConnection>> => {
      if (!mayManage()) {
        return Promise.resolve(refused);
      }
      return write(
        "refresh",
        null,
        (bound) => api.refreshSlack(bound.token, bound.workspaceId),
        (next) => takeConnection(next),
      );
    },

    /** Searches the Slack channels by part of a name. */
    searchChannels: (query: string) => loadChannels(query),

    /** The next page of the search on screen. */
    loadMoreChannels: async () => {
      const bound = binding;
      const view = snapshot.channels;
      if (
        bound === null ||
        channelsAbort !== null ||
        view.nextCursor === null ||
        view.loadingMore ||
        view.status !== "ready"
      ) {
        return;
      }
      const serial = channelsVersion;
      const started = generation;
      updateChannels({ loadingMore: true });
      const result = await api.listSlackChannels(bound.token, bound.workspaceId, {
        query: view.query,
        cursor: view.nextCursor,
      });
      if (current(started) === null || serial !== channelsVersion) {
        return;
      }
      if (!result.ok) {
        updateChannels({ loadingMore: false, problem: fail(bound, result.error) });
        return;
      }
      const known = new Set(snapshot.channels.rows.map(({ id }) => id));
      updateChannels({
        loadingMore: false,
        rows: [
          ...snapshot.channels.rows,
          ...result.value.channels.filter(({ id }) => !known.has(id)),
        ],
        nextCursor: result.value.nextCursor,
      });
    },

    /** The Zeke channels an owner or admin may link a Slack channel row to. */
    linkChoices: async (rowId: string): Promise<ActionResult<ReadonlyArray<SlackLinkChoice>>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!mayManage()) {
        return refused;
      }
      const started = generation;
      const result = await api.listSlackLinkChoices(bound.token, bound.workspaceId, rowId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      return result.ok
        ? { ok: true, value: result.value.channels }
        : { ok: false, problem: fail(bound, result.error) };
    },

    /** Links a Slack channel row to a new or an existing channel (owners and admins). */
    link: (rowId: string, target: SlackLinkTarget): Promise<ActionResult<unknown>> => {
      if (!mayManage()) {
        return Promise.resolve(refused);
      }
      return write(
        "link",
        rowId,
        (bound) => api.linkSlackChannel(bound.token, bound.workspaceId, rowId, target),
        (linked) => {
          takeRow(rowId, linked.channel);
          void workspace.refresh();
        },
      );
    },

    /** Turns a link off (owners and admins); the channel and its messages stay. */
    unlink: (rowId: string, linkId: string): Promise<ActionResult<unknown>> => {
      if (!mayUnlink()) {
        return Promise.resolve(refused);
      }
      return write(
        "unlink",
        rowId,
        (bound) => api.unlinkSlackChannel(bound.token, bound.workspaceId, linkId),
        (unlinked) => {
          takeRow(rowId, unlinked.channel);
          void workspace.refresh();
        },
      );
    },

    /**
     * Stops syncing the Zeke channel `channelId` from its details (owners
     * and admins): finds its link among the Slack channels named
     * `slackChannelName`, then turns it off. `busy` holds from the search on,
     * so a second tap starts nothing.
     */
    unlinkChannel: async (
      channelId: string,
      slackChannelName: string,
    ): Promise<ActionResult<unknown>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!mayUnlink()) {
        return refused;
      }
      if (snapshot.busy !== null) {
        return { ok: false, problem: busyProblem };
      }
      const started = generation;
      update({ busy: "unlink", busyRowId: null, notice: null });
      const found = await findLinkedRow(bound, started, channelId, slackChannelName);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!found.ok) {
        update({ busy: null });
        return { ok: false, problem: fail(bound, found.error) };
      }
      const row = found.value;
      if (row === null || row.link === null) {
        // Renamed in Slack, turned off elsewhere, or past the pages read:
        // the channel list learns which, and Zeke Sync can stop it by row.
        update({ busy: null });
        void workspace.refresh();
        return { ok: false, problem: linkNotFoundProblem };
      }
      const linkId = row.link.id;
      update({ busyRowId: row.id });
      return finishWrite(
        bound,
        started,
        (next) => api.unlinkSlackChannel(next.token, next.workspaceId, linkId),
        (unlinked) => {
          takeRow(row.id, unlinked.channel);
          void workspace.refresh();
        },
      );
    },
  };
};

export type SlackController = ReturnType<typeof createSlackController>;
