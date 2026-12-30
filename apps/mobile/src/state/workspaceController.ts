import { type ChannelNotify, isMutedSetting } from "@zeke/shared/notifySettings";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import type { CacheDb, CachedChannel, CachedReadState } from "../lib/cacheDb.ts";
import { conversationEntryOf, placeConversation } from "../lib/conversationEntry.ts";
import { failureSentence } from "../lib/failureCopy.ts";
import {
  type LiveClientMessage,
  type LiveNotice,
  liveStateChangeIntervalSeconds,
  writeLiveClientMessage,
} from "../lib/liveNotices.ts";
import {
  createLiveRoom,
  type LiveRoom,
  type LiveRoomSnapshot,
  type LiveServices,
  type LiveStatus,
} from "../lib/liveRoom.ts";
import { conversationKind, type ReadState, type SidebarInput } from "../lib/sidebarModel.ts";
import {
  type Channel,
  type ChannelList,
  type ChannelSequence,
  type Conversation,
  type ConversationCandidate,
  isChannelNotify,
  type Member,
  readChannel,
  readConversation,
  readMemberList,
} from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import { createEntryReads } from "./entryReads.ts";

/**
 * The workspace the person is in: its channels, conversations, read state,
 * people, and live room, for the workspace shell's tabs. Plain TypeScript
 * with no React Native import, so it runs in Vitest against fakes.
 *
 * It is bound to one `(account, workspace, token)` at a time by the session
 * controller. Every bind grows `generation`, and every answer, cache read
 * and live notice is checked against the generation it started in, so
 * nothing of one workspace or account ever shows in another.
 *
 * It opens from the cache at once, then asks the server; Postgres stays the
 * source of truth, and every list from the server replaces what the cache
 * said.
 */

export interface WorkspaceBinding {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
}

/**
 * A controller that lives beside the workspace (a conversation on screen,
 * the Threads list, the send queue): it is bound with the workspace, hears
 * the room's notices, and knows when the room connects. Its binding is the
 * workspace's, token included, which never reaches a screen.
 */
export interface WorkspaceParticipant {
  readonly bind: (binding: WorkspaceBinding | null) => void;
  readonly heard: (notice: LiveNotice) => void;
  readonly liveStatus: (status: LiveStatus) => void;
}

export interface WorkspaceServices {
  readonly api: ApiClient;
  readonly serverOrigin: string;
  /** The cache, or `null` when it could not be opened: the app works without it. */
  readonly cache: () => CacheDb | null;
  readonly live: LiveServices;
  readonly now: () => number;
  /** A route or the room said the session ended: the session controller checks it. */
  readonly onSessionEnded: (accountId: string) => void;
  /** The person's access to the workspace may have ended, or their role changed: load the workspaces again. */
  readonly onWorkspacesChanged: () => void;
}

export interface WorkspaceSnapshot {
  readonly accountId: string | null;
  readonly workspaceId: string | null;
  /** `loading` until the cache or the server first answered for this workspace. */
  readonly status: "idle" | "loading" | "ready";
  readonly channels: ReadonlyArray<Channel>;
  /** The conversations listed on Home. */
  readonly conversations: ReadonlyArray<Conversation>;
  /** The ones the person hid, for the DMs tab. */
  readonly hiddenConversations: ReadonlyArray<Conversation>;
  readonly readState: ReadonlyMap<string, ReadState>;
  /** The person's own notification setting per channel; a channel left out is `usual`. */
  readonly notify: ReadonlyMap<string, ChannelNotify>;
  readonly members: ReadonlyArray<Member>;
  readonly live: LiveRoomSnapshot;
  /** Why the lists may be out of date, or `null`. */
  readonly problem: string | null;
}

export type ActionResult<A = void> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly problem: string };

const idleLive: LiveRoomSnapshot = {
  status: "offline",
  presence: new Map(),
  presenceKnown: false,
  typing: new Map(),
};

const idleSnapshot: WorkspaceSnapshot = {
  accountId: null,
  workspaceId: null,
  status: "idle",
  channels: [],
  conversations: [],
  hiddenConversations: [],
  readState: new Map(),
  notify: new Map(),
  members: [],
  live: idleLive,
  problem: null,
};

export const switchedProblem = "You switched workspace or account before this finished.";

/** The gap between two `Viewing` messages: the room's interval and a margin for the network. */
const viewingGapMillis = liveStateChangeIntervalSeconds * 1000 + 500;

/**
 * The most messages one read of a conversation's new ones asks for: enough
 * for a burst during a slow read, and past it the lists are loaded.
 */
const entryPageLimit = 20;

export const sameBinding = (a: WorkspaceBinding | null, b: WorkspaceBinding | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.accountId === b.accountId &&
    a.workspaceId === b.workspaceId &&
    a.token === b.token);

const readStateOf = (sequence: ChannelSequence, activityAt: number | null): ReadState => ({
  latestSequence: sequence.latestSequence,
  lastReadSequence: sequence.lastReadSequence ?? null,
  unreadCount: sequence.unreadCount ?? 0,
  mentionCount: sequence.mentionCount ?? 0,
  activityAt,
});

const sameReadState = (saved: CachedReadState | undefined, entry: CachedReadState) =>
  saved !== undefined &&
  saved.latestSequence === entry.latestSequence &&
  saved.lastReadSequence === entry.lastReadSequence &&
  saved.unreadCount === entry.unreadCount &&
  saved.mentionCount === entry.mentionCount &&
  saved.notify === entry.notify;

const withoutId = <A extends { readonly id: string }>(items: ReadonlyArray<A>, id: string) =>
  items.filter((item) => item.id !== id);

export const createWorkspaceController = (services: WorkspaceServices) => {
  const { api } = services;
  let snapshot: WorkspaceSnapshot = idleSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Monotonic counter + per-channel versions so older sequences answers never clobber newer live counts. */
  let readStateVersion = 0;
  const readStateVersions = new Map<string, number>();
  /**
   * Monotonic counter + per-channel versions so older list/find answers never
   * undo newer stars, nor a conversation's entry read after they were asked
   * for: a read of new messages takes a version when it is sent.
   */
  let favoriteVersion = 0;
  const favoriteVersions = new Map<string, number>();
  const entryVersions = new Map<string, number>();
  /** The version when the newest lists shown were asked for: they know more than any read sent before. */
  let listsVersion = 0;
  /**
   * What the cache holds of each channel's read state, or will once the
   * writes under way are done, so a sync writes only what changed. A channel
   * left out is unknown and written: after a failed write, or a new binding.
   */
  let savedReadStates = new Map<string, CachedReadState>();
  /**
   * Monotonic counter + per-channel versions so an older `channel-sequences`
   * answer never undoes a notification setting changed here or heard live.
   */
  let notifyVersion = 0;
  const notifyVersions = new Map<string, number>();
  /**
   * Serialized per-channel notification save queue: at most one `PUT` in
   * flight per channel, coalescing rapid taps to the latest waiting choice so
   * an earlier request can never land on the server after a later one.
   */
  const notifyQueues = new Map<
    string,
    {
      queued: { readonly setting: ChannelNotify; readonly version: number } | null;
      /** True when a differing live `ChannelNotifyChanged` arrived while this queue was active. */
      sawNotice: boolean;
      waiters: Array<(result: ActionResult) => void>;
    }
  >();
  /** The last notification setting the server (or cache) confirmed, for rollback on failed saves. */
  const confirmedNotify = new Map<
    string,
    { readonly setting: ChannelNotify; readonly version: number }
  >();
  let room: LiveRoom | null = null;
  /** Hides and stars sent and not yet answered: a list from the server keeps showing them. */
  const pendingHides = new Set<string>();
  const pendingFavorites = new Map<string, boolean>();
  const listeners = new Set<() => void>();
  const participants = new Set<WorkspaceParticipant>();
  /**
   * The channels screens show, the top one last (a thread over its
   * channel claims it twice), and what the room was last told.
   */
  let viewingClaims: ReadonlyArray<string> = [];
  let toldViewing: string | null = null;
  let toldViewingAt = Number.NEGATIVE_INFINITY;
  let cancelViewing: (() => void) | null = null;

  const update = (change: Partial<WorkspaceSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  /** The binding still current for an answer that started in `started`, or `null`. */
  const current = (started: number) => (started === generation ? binding : null);

  const withFavorite = <A extends Channel | Conversation>(item: A, favBefore?: number): A => {
    const pending = pendingFavorites.get(item.id);
    if (pending !== undefined) {
      return { ...item, isFavorite: pending };
    }
    if (favBefore !== undefined && (favoriteVersions.get(item.id) ?? 0) > favBefore) {
      return { ...item, isFavorite: isFavorite(item.id) };
    }
    return item;
  };

  /** `item` with its newest entry as shown now, when that was read after `item` was asked for. */
  const withEntry = <A extends Channel | Conversation>(item: A, askedAt: number): A => {
    const known =
      (entryVersions.get(item.id) ?? 0) > askedAt
        ? snapshot.conversations.find(({ id }) => id === item.id)
        : undefined;
    return known === undefined
      ? item
      : {
          ...item,
          lastEntryAt: known.lastEntryAt,
          ...(known.lastEntryPreview === undefined
            ? {}
            : { lastEntryPreview: known.lastEntryPreview }),
        };
  };

  /** Applies the server's lists, keeping what the person changed and the server has not yet answered. */
  const applyLists = (
    channels: ReadonlyArray<Channel>,
    listed: ReadonlyArray<Conversation>,
    hidden: ReadonlyArray<Conversation>,
    favBefore?: number,
  ) => {
    const keep = <A extends Channel | Conversation>(item: A): A => withFavorite(item, favBefore);
    const pendingHidden = listed.filter(({ id }) => pendingHides.has(id));
    let conversations: ReadonlyArray<Conversation> = listed
      .filter(({ id }) => !pendingHides.has(id))
      .map(keep);
    if (favBefore !== undefined) {
      listsVersion = Math.max(listsVersion, favBefore);
      for (const [channelId, version] of entryVersions) {
        if (version <= favBefore) {
          continue;
        }
        const item = conversations.find(({ id }) => id === channelId);
        if (item !== undefined) {
          conversations = placeConversation(conversations, withEntry(item, favBefore));
        } else if (hidden.some(({ id }) => id === channelId)) {
          // Hidden when these lists were read, and brought back by the message since.
          void refreshChannels();
        }
      }
    }
    update({
      channels: channels.map(keep),
      conversations,
      hiddenConversations: [
        ...pendingHidden,
        ...hidden.filter(({ id }) => !pendingHides.has(id)),
      ].map(keep),
    });
  };

  const cachedRows = (): ReadonlyArray<CachedChannel> => {
    const accountId = snapshot.accountId ?? "";
    const row = (
      item: Channel | Conversation,
      kind: CachedChannel["kind"],
      name: string,
      isHidden: boolean,
    ): CachedChannel => {
      const state = snapshot.readState.get(item.id);
      return {
        id: item.id,
        kind,
        name,
        topic: item["_tag"] === "Channel" ? (item.description ?? null) : null,
        unreadCount: state?.unreadCount ?? 0,
        mentionCount: state?.mentionCount ?? 0,
        isFavorite: item.isFavorite === true,
        isSlackLinked: item.slack !== undefined && item.slack !== null,
        isExternal:
          item["_tag"] === "Channel" ? item.slack?.shared === true : item.slack?.external === true,
        notify: snapshot.notify.get(item.id) ?? null,
        payload: JSON.stringify(item),
        latestSequence: state?.latestSequence ?? 0,
        lastReadSequence: state?.lastReadSequence ?? null,
        isHidden,
        pinnedCount: item.pinnedCount ?? 0,
      };
    };
    const conversationRow = (conversation: Conversation, isHidden: boolean) =>
      row(
        conversation,
        conversationKind(conversation, accountId) === "group" ? "group" : "dm",
        "",
        isHidden,
      );
    return [
      ...snapshot.channels.map((channel) => row(channel, "channel", channel.name, false)),
      ...snapshot.conversations.map((conversation) => conversationRow(conversation, false)),
      ...snapshot.hiddenConversations.map((conversation) => conversationRow(conversation, true)),
    ];
  };

  /**
   * Notes `entries` as saved by `write`, which the cache runs after every
   * write asked for before it. When it fails they are unknown again, also
   * what a later write noted: at worst a row is written once more.
   */
  const savingReadStates = async (
    write: Promise<unknown>,
    entries: ReadonlyArray<CachedReadState>,
  ) => {
    const saved = savedReadStates;
    for (const entry of entries) {
      saved.set(entry.channelId, entry);
    }
    try {
      await write;
    } catch {
      for (const { channelId } of entries) {
        saved.delete(channelId);
      }
    }
  };

  const saveLists = async (started: number) => {
    const bound = current(started);
    const cache = services.cache();
    if (bound === null || cache === null) {
      return;
    }
    const rows = cachedRows();
    await savingReadStates(
      cache.replaceChannels(bound.accountId, bound.workspaceId, rows),
      rows.map((row) => ({
        channelId: row.id,
        latestSequence: row.latestSequence,
        lastReadSequence: row.lastReadSequence,
        unreadCount: row.unreadCount,
        mentionCount: row.mentionCount,
        notify: row.notify,
      })),
    );
  };

  const saveMembers = async (started: number, members: ReadonlyArray<Member>) => {
    const bound = current(started);
    const cache = services.cache();
    if (bound === null || cache === null) {
      return;
    }
    await cache
      .replaceMembers(
        bound.accountId,
        bound.workspaceId,
        members.map((member) => ({ userId: member.userId, payload: JSON.stringify(member) })),
      )
      .catch(() => undefined);
  };

  /** Draws the workspace from the cache, if it has it and the workspace is still the one bound. */
  const hydrate = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      return;
    }
    const [rows, memberRows] = await Promise.all([
      cache.listChannels(bound.accountId, bound.workspaceId).catch(() => []),
      cache.listMembers(bound.accountId, bound.workspaceId).catch(() => []),
    ]);
    if (current(started) === null || snapshot.status !== "loading" || rows.length === 0) {
      return;
    }
    const channels: Array<Channel> = [];
    const listed: Array<Conversation> = [];
    const hidden: Array<Conversation> = [];
    const readState = new Map<string, ReadState>();
    const notify = new Map<string, ChannelNotify>();
    for (const row of rows) {
      const payload = parseJson(row.payload);
      const read = row.kind === "channel" ? readChannel(payload) : readConversation(payload);
      // The count is kept in its own column, which `PinsChanged` moves without the payload.
      const counted =
        read === undefined ||
        row.pinnedCount === undefined ||
        (row.pinnedCount === 0 && read.pinnedCount === undefined)
          ? read
          : { ...read, pinnedCount: row.pinnedCount };
      const channel = counted?.["_tag"] === "Channel" ? counted : undefined;
      const conversation = counted?.["_tag"] === "Conversation" ? counted : undefined;
      if (channel !== undefined) {
        channels.push(channel);
      } else if (conversation !== undefined) {
        (row.isHidden ? hidden : listed).push(conversation);
      } else {
        continue;
      }
      readState.set(row.id, {
        latestSequence: row.latestSequence,
        lastReadSequence: row.lastReadSequence,
        unreadCount: row.unreadCount,
        mentionCount: row.mentionCount,
        activityAt: null,
      });
      if (isChannelNotify(row.notify)) {
        notify.set(row.id, row.notify);
        confirmedNotify.set(row.id, { setting: row.notify, version: notifyVersion });
      }
    }
    const members =
      readMemberList({
        _tag: "MemberList",
        members: memberRows.map(({ payload }) => parseJson(payload)),
      })?.members ?? [];
    update({ status: "ready", readState, notify, members });
    // A conversation moved by a new message was saved before the notes, which stay first.
    listed.sort((left, right) => Number(right.isNotes) - Number(left.isNotes));
    applyLists(channels, listed, hidden);
  };

  /** What a failed answer means beyond its sentence: the session or the workspace may be gone. */
  const failed = (started: number, failure: ApiFailure) => {
    const bound = current(started);
    if (bound === null) {
      return;
    }
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    } else if (failure.kind === "refused" && failure.tag === "WorkspaceNotFound") {
      services.onWorkspacesChanged();
    }
  };

  const loadSequences = async () => {
    const started = generation;
    const seqVersion = readStateVersion;
    const notifyBefore = notifyVersion;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const result = await api.listChannelSequences(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      update({ problem: failureSentence(result.error) });
      failed(started, result.error);
      return;
    }
    const readState = new Map<string, ReadState>();
    for (const sequence of result.value.channels) {
      const known = snapshot.readState.get(sequence.channelId);
      const channelVersion = readStateVersions.get(sequence.channelId) ?? 0;
      if (known !== undefined && channelVersion > seqVersion) {
        // Keep the newer live state received while this fetch was in flight.
        readState.set(sequence.channelId, known);
      } else {
        readState.set(sequence.channelId, readStateOf(sequence, known?.activityAt ?? null));
      }
    }
    for (const [channelId, known] of snapshot.readState) {
      if (!readState.has(channelId) && (readStateVersions.get(channelId) ?? 0) > seqVersion) {
        readState.set(channelId, known);
      }
    }
    const notify = new Map(snapshot.notify);
    for (const sequence of result.value.channels) {
      const { channelId, notifySetting } = sequence;
      // A setting changed here or heard live while this was in flight wins.
      const newer = (notifyVersions.get(channelId) ?? 0) > notifyBefore;
      if (notifySetting !== undefined && !newer && !notifyQueues.has(channelId)) {
        notify.set(channelId, notifySetting);
        confirmedNotify.set(channelId, { setting: notifySetting, version: notifyVersion });
      }
    }
    update({ readState, notify, problem: null });
    if (snapshot.status === "ready") {
      const cache = services.cache();
      if (cache !== null) {
        const ids = new Set<string>();
        for (const channel of snapshot.channels) ids.add(channel.id);
        for (const conversation of snapshot.conversations) ids.add(conversation.id);
        for (const conversation of snapshot.hiddenConversations) ids.add(conversation.id);
        for (const channelId of readState.keys()) ids.add(channelId);
        const entries = [...ids]
          .map((channelId): CachedReadState => {
            const state = readState.get(channelId);
            return {
              channelId,
              latestSequence: state?.latestSequence ?? 0,
              lastReadSequence: state?.lastReadSequence ?? null,
              unreadCount: state?.unreadCount ?? 0,
              mentionCount: state?.mentionCount ?? 0,
              notify: notify.get(channelId) ?? null,
            };
          })
          .filter((entry) => !sameReadState(savedReadStates.get(entry.channelId), entry));
        await savingReadStates(
          cache.updateChannelReadStates(bound.accountId, bound.workspaceId, entries),
          entries,
        );
      }
    }
  };

  let refreshSequences = coalesced(loadSequences);

  const loadChannels = async () => {
    const started = generation;
    const favBefore = favoriteVersion;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const result = await api.listChannels(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      update({ status: "ready", problem: failureSentence(result.error) });
      failed(started, result.error);
      return;
    }
    update({ status: "ready", problem: null });
    applyLists(
      result.value.channels,
      result.value.conversations,
      result.value.hiddenConversations ?? [],
      favBefore,
    );
    await scheduleSaveLists();
    await refreshSequences();
  };

  /** Grows with every members list asked for or written here, so an older answer never paints over a newer one. */
  let membersVersion = 0;

  const loadMembers = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    membersVersion += 1;
    const serial = membersVersion;
    const result = await api.listMembers(bound.token, bound.workspaceId);
    if (current(started) === null || serial !== membersVersion) {
      return;
    }
    if (!result.ok) {
      failed(started, result.error);
      return;
    }
    update({ members: result.value.members });
    await saveMembers(started, result.value.members);
  };

  /**
   * Reads the new messages of a listed conversation, from sequence `from`,
   * and shows its preview, place and time as the server's list would.
   * Answers the latest sequence covered, or `null` when only the lists can say.
   */
  const readEntry = async (started: number, channelId: string, from: number, sequence: number) => {
    const bound = current(started);
    if (bound === null) {
      return sequence;
    }
    favoriteVersion += 1;
    const version = favoriteVersion;
    const result = await api.listMessagesAfter(
      bound.token,
      bound.workspaceId,
      channelId,
      from - 1,
      entryPageLimit,
    );
    if (current(started) === null || listsVersion >= version) {
      // Lists asked for after this read already say it, and any change since.
      return sequence;
    }
    const known = snapshot.conversations.find(({ id }) => id === channelId);
    const entry =
      result.ok && known !== undefined
        ? conversationEntryOf(known, result.value, sequence, bound.accountId)
        : null;
    if (!result.ok || known === undefined || entry === null) {
      return null;
    }
    const conversation = { ...known, ...entry };
    entryVersions.set(channelId, version);
    update({ conversations: placeConversation(snapshot.conversations, conversation) });
    void services
      .cache()
      ?.updateConversationEntry(
        bound.accountId,
        bound.workspaceId,
        channelId,
        JSON.stringify(conversation),
        Date.parse(entry.lastEntryAt),
      )
      .catch(() => undefined);
    return result.value.latestSequence;
  };

  const newEntryReads = (started: number) =>
    createEntryReads({
      read: (channelId, from, sequence) => readEntry(started, channelId, from, sequence),
      loadLists: () => {
        if (current(started) !== null) {
          void refreshChannels();
        }
      },
    });
  let entryReads = newEntryReads(generation);

  let scheduleSaveLists = coalesced(() => saveLists(generation));
  let refreshChannels = coalesced(loadChannels);
  let refreshMembers = coalesced(loadMembers);

  const resetRunners = () => {
    const boundGen = generation;
    scheduleSaveLists = coalesced(() => saveLists(boundGen));
    refreshSequences = coalesced(loadSequences);
    refreshChannels = coalesced(loadChannels);
    refreshMembers = coalesced(loadMembers);
    entryReads = newEntryReads(boundGen);
  };

  const refresh = async () => {
    await Promise.all([refreshChannels(), refreshMembers()]);
  };

  const setReadState = (channelId: string, change: (state: ReadState) => ReadState) => {
    readStateVersion += 1;
    readStateVersions.set(channelId, readStateVersion);
    const known = snapshot.readState.get(channelId) ?? {
      latestSequence: 0,
      lastReadSequence: null,
      unreadCount: 0,
      mentionCount: 0,
      activityAt: null,
    };
    const next = change(known);
    const readState = new Map(snapshot.readState);
    readState.set(channelId, next);
    update({ readState });
    const bound = binding;
    if (snapshot.status === "ready" && bound !== null) {
      const cache = services.cache();
      const saved = savedReadStates.get(channelId);
      if (cache !== null) {
        const { latestSequence, lastReadSequence, unreadCount, mentionCount } = next;
        void savingReadStates(
          cache.updateChannelReadState(bound.accountId, bound.workspaceId, channelId, next),
          saved === undefined
            ? []
            : [{ ...saved, latestSequence, lastReadSequence, unreadCount, mentionCount }],
        );
      }
    }
  };

  const setNotify = (channelId: string, setting: ChannelNotify) => {
    notifyVersion += 1;
    notifyVersions.set(channelId, notifyVersion);
    const notify = new Map(snapshot.notify);
    notify.set(channelId, setting);
    update({ notify });
    const bound = binding;
    if (snapshot.status === "ready" && bound !== null) {
      const cache = services.cache();
      const saved = savedReadStates.get(channelId);
      if (cache !== null) {
        void savingReadStates(
          cache.updateChannelNotify(bound.accountId, bound.workspaceId, channelId, setting),
          saved === undefined ? [] : [{ ...saved, notify: setting }],
        );
      }
    }
  };

  const isListed = (channelId: string) =>
    snapshot.channels.some(({ id }) => id === channelId) ||
    snapshot.conversations.some(({ id }) => id === channelId);

  /**
   * A new message: counted at once when the notice says enough (who wrote
   * it, whether it is in the main list, whom it mentions), as the desktop
   * app does; anything it cannot count (missing fields, skipped or out-of-order
   * sequences, `@here`) is asked of the server.
   */
  const heardMessage = (notice: Extract<LiveNotice, { _tag: "ChannelMessage" }>) => {
    const viewerId = snapshot.accountId;
    const hasAuthor = notice.authorUserId !== undefined;
    // `authorUserId: null` is a Slack-only author: someone other than the viewer.
    const fromOther = hasAuthor && notice.authorUserId !== viewerId;
    const mentionsMe =
      fromOther &&
      notice.mentions !== undefined &&
      (notice.mentions.channel || notice.mentions.userIds.some((id) => id === viewerId));
    const known = snapshot.readState.get(notice.channelId);
    const previousSequence = known?.latestSequence ?? 0;
    const hasGapOrOutOfOrder =
      notice.sequence > previousSequence + 1 || notice.sequence < previousSequence;
    const missingCountingFields = !hasAuthor || notice.inMainList === undefined;
    if (!missingCountingFields) {
      setReadState(notice.channelId, (state) =>
        notice.sequence <= state.latestSequence
          ? state
          : {
              ...state,
              latestSequence: notice.sequence,
              unreadCount:
                fromOther && notice.inMainList === true
                  ? Math.min(unreadCountCap, state.unreadCount + 1)
                  : state.unreadCount,
              mentionCount: mentionsMe
                ? Math.min(unreadCountCap, state.mentionCount + 1)
                : state.mentionCount,
              activityAt: services.now(),
            },
      );
    }
    if (
      (notice.mentions?.here === true && fromOther) ||
      hasGapOrOutOfOrder ||
      missingCountingFields
    ) {
      void refreshSequences();
    }
    if (snapshot.channels.some(({ id }) => id === notice.channelId)) {
      return;
    }
    if (
      hasAuthor &&
      notice.inMainList !== undefined &&
      snapshot.problem === null &&
      snapshot.conversations.some(({ id }) => id === notice.channelId)
    ) {
      // A listed one has a new preview and place, which its message says.
      entryReads.heard({
        channelId: notice.channelId,
        sequence: notice.sequence,
        inMainList: notice.inMainList,
        previousSequence,
      });
    } else {
      // A new or hidden conversation comes back to Home with its message;
      // a line of the history has no author, and the lists clear a problem.
      void refreshChannels();
    }
  };

  const heard = (notice: LiveNotice) => {
    switch (notice["_tag"]) {
      case "ChannelMessage":
        heardMessage(notice);
        return;
      case "MessagesChanged": {
        const lastRead = snapshot.readState.get(notice.channelId)?.lastReadSequence ?? null;
        const readPast =
          notice.deletedSequence !== undefined &&
          lastRead !== null &&
          lastRead >= notice.deletedSequence &&
          notice.mentionsRemoved !== true;
        if (
          notice.mentions !== undefined ||
          notice.mentionsRemoved === true ||
          (notice.countsChanged === true && !readPast)
        ) {
          void refreshSequences();
        }
        // Editing or deleting a DM's message can change its `lastEntryPreview`.
        if (
          notice.reactionOnly !== true &&
          !snapshot.channels.some(({ id }) => id === notice.channelId)
        ) {
          void refreshChannels();
        }
        return;
      }
      case "ChannelRead":
        setReadState(notice.channelId, (state) => {
          if (
            state.lastReadSequence !== null &&
            notice.lastReadSequence <= state.lastReadSequence
          ) {
            return state;
          }
          const caughtUp = notice.lastReadSequence >= state.latestSequence;
          return {
            ...state,
            lastReadSequence: notice.lastReadSequence,
            unreadCount: caughtUp ? 0 : state.unreadCount,
            mentionCount: caughtUp ? 0 : state.mentionCount,
          };
        });
        if (
          notice.lastReadSequence < (snapshot.readState.get(notice.channelId)?.latestSequence ?? 0)
        ) {
          void refreshSequences();
        }
        return;
      case "ChannelUnread":
        setReadState(notice.channelId, (state) => ({
          ...state,
          latestSequence: Math.max(state.latestSequence, notice.latestSequence),
          lastReadSequence: notice.lastReadSequence,
          unreadCount: notice.unreadCount,
          mentionCount: notice.mentionCount,
        }));
        return;
      case "ChannelsChanged":
        void refreshChannels();
        return;
      case "ChannelNotifyChanged": {
        const activeQueue = notifyQueues.get(notice.channelId);
        if (activeQueue !== undefined) {
          // A local save is in flight or queued: remember the server's value for rollback
          // without flickering the UI back to an earlier echo. If it differs from what is
          // shown (e.g. another device saved a newer choice), reconcile once the queue drains.
          if (notice.setting !== snapshot.notify.get(notice.channelId)) {
            activeQueue.sawNotice = true;
          }
          confirmedNotify.set(notice.channelId, {
            setting: notice.setting,
            version: notifyVersion,
          });
        } else {
          setNotify(notice.channelId, notice.setting);
          confirmedNotify.set(notice.channelId, {
            setting: notice.setting,
            version: notifyVersion,
          });
        }
        return;
      }
      case "SlackChanged":
        if (notice.linksChanged !== false) {
          void refreshChannels();
        }
        return;
      case "MembersChanged":
        void refreshMembers();
        services.onWorkspacesChanged();
        return;
      case "PinsChanged":
        setPinnedCount(notice.channelId, notice.pinnedCount);
        return;
      default:
        // Threads, reactions, the Inbox and the account's notification
        // settings have controllers of their own.
        return;
    }
  };

  const openRoom = (started: number, bound: WorkspaceBinding) => {
    room = createLiveRoom({
      serverOrigin: services.serverOrigin,
      workspaceId: bound.workspaceId,
      token: bound.token,
      services: services.live,
      now: services.now,
      checkLive: (token, workspaceId) => api.checkLive(token, workspaceId),
      onNotice: (notice) => {
        if (current(started) !== null) {
          heard(notice);
          for (const participant of participants) {
            participant.heard(notice);
          }
        }
      },
      onChange: (live) => {
        if (current(started) === null) {
          return;
        }
        const changed = live.status !== snapshot.live.status;
        update({ live });
        if (!changed) {
          return;
        }
        if (live.status === "connected") {
          // A new connection knows nothing of what this one was viewing.
          toldViewing = null;
          toldViewingAt = Number.NEGATIVE_INFINITY;
          tellViewing();
        }
        for (const participant of participants) {
          participant.liveStatus(live.status);
        }
      },
      onCatchUp: () => {
        if (current(started) !== null) {
          void refresh();
        }
      },
      onAccessEnded: () => {
        if (current(started) !== null) {
          services.onWorkspacesChanged();
        }
      },
      onSessionEnded: () => {
        if (current(started) !== null) {
          services.onSessionEnded(bound.accountId);
        }
      },
    });
    room.start();
  };

  const closeRoom = () => {
    room?.stop();
    room = null;
  };

  /**
   * Tells the room the channel on screen when it changed, at most once per
   * `liveStateChangeIntervalSeconds` and a margin, as `Live.ts` asks: a
   * change sooner waits, and the room hears the latest.
   */
  const tellViewing = () => {
    cancelViewing?.();
    cancelViewing = null;
    const viewing = viewingClaims.at(-1) ?? null;
    if (room === null || viewing === toldViewing) {
      return;
    }
    const wait = toldViewingAt + viewingGapMillis - services.now();
    if (wait > 0) {
      cancelViewing = services.live.setTimer(tellViewing, wait);
      return;
    }
    if (room.send(writeLiveClientMessage({ _tag: "Viewing", channelId: viewing }))) {
      toldViewing = viewing;
      toldViewingAt = services.now();
    }
  };

  /** Moves a conversation between Home's list and the hidden ones. */
  const moveConversation = (channelId: string, toHidden: boolean, index?: number) => {
    const from = toHidden ? snapshot.conversations : snapshot.hiddenConversations;
    const conversation = from.find(({ id }) => id === channelId);
    if (conversation === undefined) {
      return;
    }
    const to = toHidden ? snapshot.hiddenConversations : snapshot.conversations;
    const placed = [...withoutId(to, channelId)];
    placed.splice(index ?? 0, 0, conversation);
    update(
      toHidden
        ? { conversations: withoutId(from, channelId), hiddenConversations: placed }
        : { conversations: placed, hiddenConversations: withoutId(from, channelId) },
    );
  };

  const setFavorite = (channelId: string, favorite: boolean) => {
    favoriteVersion += 1;
    favoriteVersions.set(channelId, favoriteVersion);
    const star = <A extends Channel | Conversation>(item: A): A =>
      item.id === channelId ? { ...item, isFavorite: favorite } : item;
    update({
      channels: snapshot.channels.map(star),
      conversations: snapshot.conversations.map(star),
      hiddenConversations: snapshot.hiddenConversations.map(star),
    });
  };

  /** A channel's count of shown pins, as `PinsChanged` or a pin's answer says it; kept in the cache too. */
  const setPinnedCount = (channelId: string, pinnedCount: number) => {
    const known = [
      ...snapshot.channels,
      ...snapshot.conversations,
      ...snapshot.hiddenConversations,
    ].find(({ id }) => id === channelId);
    if (known === undefined || (known.pinnedCount ?? 0) === pinnedCount) {
      return;
    }
    const counted = <A extends Channel | Conversation>(item: A): A =>
      item.id === channelId ? { ...item, pinnedCount } : item;
    update({
      channels: snapshot.channels.map(counted),
      conversations: snapshot.conversations.map(counted),
      hiddenConversations: snapshot.hiddenConversations.map(counted),
    });
    const bound = binding;
    const cache = services.cache();
    if (bound !== null && cache !== null) {
      void cache
        .updateChannelPinnedCount(bound.accountId, bound.workspaceId, channelId, pinnedCount)
        .catch(() => undefined);
    }
  };

  const isFavorite = (channelId: string) =>
    [...snapshot.channels, ...snapshot.conversations, ...snapshot.hiddenConversations].find(
      ({ id }) => id === channelId,
    )?.isFavorite === true;

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Binds the controller to a workspace of an account, or to nothing.
     * The same binding again changes nothing; any other starts over from
     * the cache, with a new live room.
     */
    bind: (next: WorkspaceBinding | null) => {
      if (sameBinding(binding, next)) {
        return;
      }
      generation += 1;
      const started = generation;
      binding = next;
      closeRoom();
      cancelViewing?.();
      cancelViewing = null;
      viewingClaims = [];
      toldViewing = null;
      toldViewingAt = Number.NEGATIVE_INFINITY;
      resetRunners();
      readStateVersions.clear();
      favoriteVersions.clear();
      entryVersions.clear();
      savedReadStates = new Map();
      notifyVersions.clear();
      for (const queue of notifyQueues.values()) {
        for (const resolve of queue.waiters) {
          resolve({ ok: false, problem: switchedProblem });
        }
      }
      notifyQueues.clear();
      confirmedNotify.clear();
      pendingHides.clear();
      pendingFavorites.clear();
      if (next === null) {
        update(idleSnapshot);
        for (const participant of participants) {
          participant.bind(null);
        }
        return;
      }
      update({
        ...idleSnapshot,
        accountId: next.accountId,
        workspaceId: next.workspaceId,
        status: "loading",
        live: { ...idleLive, status: "connecting" },
      });
      for (const participant of participants) {
        participant.bind(next);
      }
      openRoom(started, next);
      void hydrate(started, next).then(() => {
        if (current(started) !== null) {
          void refresh();
        }
      });
    },

    /** Loads the lists again, as pulling down does. */
    refresh,

    /**
     * Binds `participant` with the workspace from now on, and at once with
     * the current binding; the answer lets it go.
     */
    attach: (participant: WorkspaceParticipant) => {
      participants.add(participant);
      participant.bind(binding);
      participant.liveStatus(snapshot.live.status);
      return () => {
        participants.delete(participant);
      };
    },

    /** A pin's or an unpin's answer: the channel's count of shown pins now. */
    setPinnedCount,

    /** Sends `message` to the room when connected; `false` when it was not sent. */
    sendLive: (message: LiveClientMessage): boolean =>
      room?.send(writeLiveClientMessage(message)) ?? false,

    /** A screen shows `channelId`: the room sends a public channel's messages to its viewers. */
    setViewing: (channelId: string) => {
      viewingClaims = [...viewingClaims, channelId];
      tellViewing();
    },

    /** A screen of `channelId` went away; the screens still open keep theirs. */
    stopViewing: (channelId: string) => {
      const index = viewingClaims.lastIndexOf(channelId);
      if (index !== -1) {
        viewingClaims = viewingClaims.filter((_, itemIndex) => itemIndex !== index);
        tellViewing();
      }
    },

    /** This phone moved its read position: counted at once, as the room's own `ChannelRead` would. */
    noteChannelRead: (channelId: string, lastReadSequence: number) => {
      heard({ _tag: "ChannelRead", channelId, lastReadSequence });
    },

    /** This phone marked a channel unread: counted at once, as the room's own `ChannelUnread` would. */
    noteChannelUnread: (
      channelId: string,
      position: Omit<Extract<LiveNotice, { _tag: "ChannelUnread" }>, "_tag" | "channelId">,
    ) => {
      heard({ _tag: "ChannelUnread", channelId, ...position });
    },

    /**
     * Retries a disconnected live room and reloads lists: the banner's "Try again".
     * Keeps an already-connected live socket intact when only lists failed.
     */
    reconnect: () => {
      const bound = binding;
      if (bound === null) {
        return;
      }
      if (room === null) {
        openRoom(generation, bound);
      } else {
        room.retry();
      }
      void refresh();
    },

    /** Called after `/api/me` confirmed the session following a `session-ended` close. */
    sessionConfirmed: () => {
      if (binding === null) {
        return;
      }
      room?.resumeSession();
      void refresh();
    },

    /** Hides a conversation from Home at once; it comes back if the server refuses. */
    hideConversation: async (channelId: string): Promise<ActionResult> => {
      const bound = binding;
      const index = snapshot.conversations.findIndex(({ id }) => id === channelId);
      const conversation = snapshot.conversations[index];
      if (bound === null || conversation === undefined || conversation.isNotes) {
        return { ok: false, problem: "That conversation can't be hidden." };
      }
      const started = generation;
      pendingHides.add(channelId);
      moveConversation(channelId, true);
      const result = await api.hideConversation(bound.token, bound.workspaceId, channelId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      pendingHides.delete(channelId);
      if (!result.ok) {
        moveConversation(channelId, false, index);
        failed(started, result.error);
        return { ok: false, problem: failureSentence(result.error) };
      }
      await saveLists(started);
      return { ok: true, value: undefined };
    },

    /** Stars or unstars a channel or conversation at once; it flips back if the server refuses. */
    toggleFavorite: async (channelId: string): Promise<ActionResult> => {
      const bound = binding;
      if (bound === null || pendingFavorites.has(channelId)) {
        return { ok: false, problem: "Wait a moment and try again." };
      }
      const started = generation;
      const favorite = !isFavorite(channelId);
      pendingFavorites.set(channelId, favorite);
      setFavorite(channelId, favorite);
      const result = await api.setChannelFavorite(
        bound.token,
        bound.workspaceId,
        channelId,
        favorite,
      );
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      pendingFavorites.delete(channelId);
      if (!result.ok) {
        setFavorite(channelId, !favorite);
        failed(started, result.error);
        return { ok: false, problem: failureSentence(result.error) };
      }
      setFavorite(channelId, result.value.favorite);
      await saveLists(started);
      return { ok: true, value: undefined };
    },

    /**
     * Sets the person's own notification setting for a channel or
     * conversation at once; it goes back if the server refuses. Changes for
     * one channel go to the server one at a time, coalescing quick taps into
     * the latest choice, so an earlier choice can never overwrite a later one.
     */
    setChannelNotify: (channelId: string, setting: ChannelNotify): Promise<ActionResult> => {
      const bound = binding;
      if (bound === null) {
        return Promise.resolve({ ok: false, problem: switchedProblem });
      }
      const started = generation;
      setNotify(channelId, setting);
      const version = notifyVersion;
      const existing = notifyQueues.get(channelId);
      if (existing !== undefined) {
        existing.queued = { setting, version };
        return new Promise<ActionResult>((resolve) => {
          existing.waiters.push(resolve);
        });
      }
      const queue: {
        queued: { readonly setting: ChannelNotify; readonly version: number } | null;
        sawNotice: boolean;
        waiters: Array<(result: ActionResult) => void>;
      } = { queued: null, sawNotice: false, waiters: [] };
      notifyQueues.set(channelId, queue);
      return (async (): Promise<ActionResult> => {
        let next: { readonly setting: ChannelNotify; readonly version: number } = {
          setting,
          version,
        };
        try {
          for (;;) {
            const result = await api.setChannelNotify(
              bound.token,
              bound.workspaceId,
              channelId,
              next.setting,
            );
            if (current(started) === null) {
              for (const resolve of queue.waiters) {
                resolve({ ok: false, problem: switchedProblem });
              }
              return { ok: false, problem: switchedProblem };
            }
            if (result.ok) {
              if (next.version >= (confirmedNotify.get(channelId)?.version ?? 0)) {
                confirmedNotify.set(channelId, {
                  setting: result.value.setting,
                  version: next.version,
                });
              }
            } else {
              failed(started, result.error);
              if (current(started) === null) {
                for (const resolve of queue.waiters) {
                  resolve({ ok: false, problem: switchedProblem });
                }
                return { ok: false, problem: switchedProblem };
              }
            }
            if (queue.queued !== null) {
              next = queue.queued;
              queue.queued = null;
              continue;
            }
            if (notifyQueues.get(channelId) === queue) {
              notifyQueues.delete(channelId);
            }
            const latest = (notifyVersions.get(channelId) ?? 0) === next.version;
            const outcome: ActionResult = result.ok
              ? { ok: true, value: undefined }
              : { ok: false, problem: failureSentence(result.error) };
            if (!result.ok) {
              if (latest) {
                setNotify(channelId, confirmedNotify.get(channelId)?.setting ?? "usual");
              }
            } else if (latest) {
              setNotify(channelId, result.value.setting);
            }
            if (queue.sawNotice) {
              // Another device's live notice landed during the save: reconcile with the server.
              void refreshSequences();
            }
            for (const resolve of queue.waiters) {
              resolve(outcome);
            }
            return outcome;
          }
        } finally {
          if (notifyQueues.get(channelId) === queue) {
            notifyQueues.delete(channelId);
          }
        }
      })();
    },

    /** Current monotonic favorite-change version; capture before a channel-list write so newer stars stay kept. */
    favoriteVersion: () => favoriteVersion,

    /**
     * Shows the person's lists a channel route answered (joining or leaving
     * one), as a refresh would, then reads the counts again. The caller
     * drops a list answered for an earlier binding and passes `favBefore`
     * captured before the request so newer stars survive delayed answers.
     */
    applyChannelList: (list: ChannelList, favBefore: number) => {
      update({ status: "ready" });
      applyLists(list.channels, list.conversations, list.hiddenConversations ?? [], favBefore);
      void scheduleSaveLists();
      void refreshSequences();
    },

    /**
     * Shows a channel as a write answered it (created, renamed, described,
     * archived): it replaces the one with its id, or joins the list in
     * Home's order when the person is in it.
     */
    putChannel: (channel: Channel) => {
      const kept = withFavorite(channel);
      const known = snapshot.channels.some(({ id }) => id === channel.id);
      if (!known && channel.isInChannel === false) {
        return;
      }
      const channels = known
        ? snapshot.channels.map((item) => (item.id === channel.id ? kept : item))
        : [...snapshot.channels, kept].sort(
            (left, right) =>
              Number(right.isGeneral) - Number(left.isGeneral) ||
              left.name.localeCompare(right.name),
          );
      update({ channels });
      if (snapshot.status === "ready") {
        void scheduleSaveLists();
      }
      if (!known) {
        void refreshSequences();
      }
    },

    /**
     * Shows the people a member write answered (a role or end date changed,
     * someone removed), then loads them again: a list asked for before the
     * write is dropped, so it never brings back what the write changed.
     */
    putMembers: (members: ReadonlyArray<Member>) => {
      const started = generation;
      membersVersion += 1;
      update({ members });
      void saveMembers(started, members);
      void refreshMembers();
    },

    /** Shows one member as a write answered them, as {@link putMembers} does for a whole list. */
    putMember: (member: Member) => {
      const known = snapshot.members.some(({ userId }) => userId === member.userId);
      const started = generation;
      membersVersion += 1;
      const members = known
        ? snapshot.members.map((item) => (item.userId === member.userId ? member : item))
        : snapshot.members;
      update({ members });
      void saveMembers(started, members);
      void refreshMembers();
    },

    /** The people the person may start a conversation with. */
    loadCandidates: async (): Promise<ActionResult<ReadonlyArray<ConversationCandidate>>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      const started = generation;
      const result = await api.listConversationCandidates(bound.token, bound.workspaceId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!result.ok) {
        failed(started, result.error);
        return { ok: false, problem: failureSentence(result.error) };
      }
      return { ok: true, value: result.value.people };
    },

    /**
     * The conversation of the person and `userIds` (the others): the one
     * they have, opened without bringing a hidden one back, or a new one.
     * Answers its channel id.
     */
    openConversation: async (userIds: ReadonlyArray<string>): Promise<ActionResult<string>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      const started = generation;
      const favBefore = favoriteVersion;
      const found = await api.findConversation(bound.token, bound.workspaceId, userIds);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (found.ok && found.value.conversation !== null) {
        const conversation = withEntry(
          withFavorite(found.value.conversation, favBefore),
          favBefore,
        );
        // Keep the found conversation in local state so ChannelScreen can render
        // it immediately even if lists were stale, without changing hidden status.
        if (snapshot.conversations.some(({ id }) => id === conversation.id)) {
          update({
            conversations: snapshot.conversations.map((item) =>
              item.id === conversation.id ? conversation : item,
            ),
          });
        } else if (snapshot.hiddenConversations.some(({ id }) => id === conversation.id)) {
          update({
            hiddenConversations: snapshot.hiddenConversations.map((item) =>
              item.id === conversation.id ? conversation : item,
            ),
          });
        } else {
          update({ conversations: [conversation, ...snapshot.conversations] });
        }
        if (snapshot.status === "ready") {
          void scheduleSaveLists();
        }
        return { ok: true, value: conversation.id };
      }
      if (!found.ok) {
        failed(started, found.error);
        return { ok: false, problem: failureSentence(found.error) };
      }
      const opened = await api.startConversation(bound.token, bound.workspaceId, userIds);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      if (!opened.ok) {
        failed(started, opened.error);
        return { ok: false, problem: failureSentence(opened.error) };
      }
      const { conversation } = opened.value;
      if (!isListed(conversation.id)) {
        update({
          conversations: [conversation, ...snapshot.conversations],
          hiddenConversations: withoutId(snapshot.hiddenConversations, conversation.id),
        });
      }
      void refreshChannels();
      return { ok: true, value: conversation.id };
    },
  };
};

export type WorkspaceController = ReturnType<typeof createWorkspaceController>;

/** What the sidebar model reads of a snapshot. */
export const sidebarInputOf = (snapshot: WorkspaceSnapshot): SidebarInput => ({
  viewerId: snapshot.accountId ?? "",
  channels: snapshot.channels,
  conversations: snapshot.conversations,
  hiddenConversations: snapshot.hiddenConversations,
  readState: snapshot.readState,
  presence: snapshot.live.presence,
  notify: snapshot.notify,
});

/** Whether the person muted `channelId` (its own setting is "Nothing"). */
export const isMuted = (snapshot: WorkspaceSnapshot, channelId: string) =>
  isMutedSetting(snapshot.notify.get(channelId) ?? "usual");

const parseJson = (text: string | null): unknown => {
  if (text === null) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
