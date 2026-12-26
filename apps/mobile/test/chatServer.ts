import { DatabaseSync } from "node:sqlite";
import { createApiClient } from "../src/lib/apiClient.ts";
import { type CacheDb, openCacheDb } from "../src/lib/cacheDb.ts";
import type { LiveClientMessage, LiveNotice } from "../src/lib/liveNotices.ts";
import type { LiveStatus, SetTimer } from "../src/lib/liveRoom.ts";
import { isRecord } from "../src/lib/wire.ts";
import type { ChatServices } from "../src/state/chatServices.ts";
import { createDraftsController } from "../src/state/draftsController.ts";
import { createFileAccess } from "../src/state/fileAccess.ts";
import { createSavedMarks } from "../src/state/savedMarks.ts";
import { createSendQueue } from "../src/state/sendQueue.ts";
import { type FilePlatform, noFilePlatform } from "../src/state/sessionController.ts";
import { createUploadController } from "../src/state/uploadController.ts";
import type {
  WorkspaceBinding,
  WorkspaceParticipant,
  WorkspaceSnapshot,
} from "../src/state/workspaceController.ts";
import {
  ada,
  acmeWorkspace,
  bram,
  fakeAppActivity,
  type FakeRoute,
  fakeFetch,
  json,
  nodeSqliteDriver,
  noWait,
} from "./fakes.ts";
import { localTime, type MessageBody, messageBody, person, uuidOf } from "./chatSamples.ts";
import { generalChannel } from "./shellSamples.ts";

/**
 * A channel's message routes as the server answers them, over messages
 * kept in memory: pages by position, changes, sends (idempotent by
 * `clientMessageId`), edits, deletes, reactions, threads, read marks,
 * follows, the channel's people and the Threads list. With switches for
 * going offline, holding a route's answer, and refusing a route.
 */

export const serverOrigin = "https://work.zeke.so";

type Body = Record<string, unknown>;

interface ServerDraft {
  readonly id: string;
  readonly userId: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly picked: ReadonlyArray<unknown>;
  readonly updatedAt: string;
  /** Sent or deleted: refused for good. */
  readonly isOver: boolean;
}

const isPlainReply = (message: Body) =>
  isRecord(message["reply"]) && message["reply"]["alsoInChannel"] !== true;

const isDropped = (message: Body) => message["deletedAt"] !== null && message["thread"] === null;

const positionOf = (message: Body) => Number(message["position"]);

export const chatServer = () => {
  const messages = new Map<string, Array<MessageBody>>();
  let latestChange = 0;
  const tokens = new Map<string, string>([
    ["ada-token", ada.id],
    ["ada-token-2", ada.id],
    ["bram-token", bram.id],
  ]);
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const heldAnswers = new Map<string, Array<() => void>>();
  const holdingAnswers = new Set<string>();
  const refusing = new Map<string, Response>();
  /** Saves the message, then loses the answer: a send whose reply never arrived. */
  let loseNextSendAnswer = false;
  let offline = false;
  /** Every person's drafts, by id; an ended one has no box any more (`packages/db`'s `messageDrafts.ts`). */
  const drafts = new Map<string, ServerDraft>();
  let keepsDrafts = true;
  /** The channels nobody may write in now: their drafts are kept, neither listed nor saved. */
  const closedChannels = new Set<string>();
  let draftSaves = 0;
  const threadsLists = new Map<string, Body>();
  const channelMembers = new Map<string, Body>();
  const publicChannels: Array<Body> = [];

  const listOf = (channelId: string) => {
    const list = messages.get(channelId) ?? [];
    messages.set(channelId, list);
    return list;
  };

  const latestSequenceOf = (channelId: string) =>
    listOf(channelId).reduce((largest, message) => Math.max(largest, message.sequence), 0);

  const replace = (channelId: string, next: MessageBody) => {
    const list = listOf(channelId);
    const index = list.findIndex(({ id }) => id === next.id);
    list[index] = next;
    return next;
  };

  const find = (channelId: string, id: string) => listOf(channelId).find((m) => m.id === id);

  const touch = (channelId: string, message: MessageBody, edit: Body) => {
    latestChange += 1;
    return replace(channelId, { ...message, ...edit, change: latestChange });
  };

  /** A message written by someone (Bram by default), as the server would save it. */
  const add = (
    channelId: string,
    fields: {
      readonly text?: string;
      readonly author?: Body | null;
      readonly parentId?: string;
      readonly alsoInChannel?: boolean;
      readonly clientMessageId?: string;
      readonly createdAt?: string;
      readonly mentions?: Body | null;
    } = {},
  ): MessageBody => {
    const sequence = latestSequenceOf(channelId) + 1;
    const parent = fields.parentId === undefined ? undefined : find(channelId, fields.parentId);
    let reply: Body | null = null;
    if (parent !== undefined) {
      const thread = isRecord(parent["thread"]) ? parent["thread"] : null;
      const replyCount = (thread === null ? 0 : Number(thread["replyCount"])) + 1;
      const authorId = isRecord(fields.author) ? String(fields.author["userId"]) : bram.id;
      const summary = {
        replyCount,
        lastReplyAt: localTime(10, sequence),
        lastReplySequence: sequence,
        recentRepliers: [{ userId: authorId, name: authorId === ada.id ? ada.name : bram.name }],
        following: thread === null ? false : thread["following"] === true,
        lastSeenSequence: thread === null ? 0 : Number(thread["lastSeenSequence"]),
      };
      replace(channelId, { ...parent, thread: summary });
      reply = {
        parentMessageId: parent.id,
        parentSequence: parent.sequence,
        parentPosition: parent["position"],
        parentExcerpt: String(parent["text"]).slice(0, 80),
        parentExcerptCut: false,
        alsoInChannel: fields.alsoInChannel === true,
        thread: summary,
      };
    }
    const message = messageBody(sequence, {
      channelId,
      text: fields.text ?? `Message ${sequence}`,
      author: fields.author === undefined ? person(bram) : fields.author,
      reply,
      ...(fields.clientMessageId === undefined ? {} : { clientMessageId: fields.clientMessageId }),
      ...(fields.createdAt === undefined ? {} : { createdAt: fields.createdAt }),
      ...(fields.mentions === undefined ? {} : { mentions: fields.mentions }),
    });
    listOf(channelId).push(message);
    return message;
  };

  /** Deletes a message as the server does: a tombstone, and its parent's new summary for a reply. */
  const remove = (channelId: string, id: string): Array<MessageBody> => {
    const message = find(channelId, id);
    if (message === undefined) {
      return [];
    }
    const changed: Array<MessageBody> = [
      touch(channelId, message, {
        deletedAt: localTime(11),
        text: "",
        author: null,
        mentions: null,
        editedAt: null,
        reactions: [],
        ...(isRecord(message["reply"]) ? { reply: null } : {}),
      }),
    ];
    const reply = message["reply"];
    if (isRecord(reply)) {
      const parent = find(channelId, String(reply["parentMessageId"]));
      if (parent !== undefined && isRecord(parent["thread"])) {
        const left = listOf(channelId).filter(
          (each) =>
            isRecord(each["reply"]) &&
            each["reply"]["parentMessageId"] === parent.id &&
            each["deletedAt"] === null,
        );
        const last = left.at(-1);
        const thread =
          last === undefined
            ? null
            : { ...parent["thread"], replyCount: left.length, lastReplySequence: last.sequence };
        changed.push(touch(channelId, parent, { thread }));
      }
    }
    return changed;
  };

  /** Saves a draft as the server does: `null` for one that is over. */
  const saveDraft = (
    draft: Pick<ServerDraft, "id" | "channelId" | "text"> & Partial<ServerDraft>,
  ): ServerDraft | null => {
    const saved: ServerDraft = {
      userId: ada.id,
      parentMessageId: null,
      picked: [],
      ...draft,
      updatedAt: new Date(Date.parse(localTime(14)) + (draftSaves += 1)).toISOString(),
      isOver: false,
    };
    if (drafts.get(saved.id)?.isOver === true) {
      return null;
    }
    for (const [id, other] of drafts) {
      if (
        !other.isOver &&
        other.userId === saved.userId &&
        other.channelId === saved.channelId &&
        other.parentMessageId === saved.parentMessageId
      ) {
        drafts.delete(id);
      }
    }
    drafts.set(saved.id, saved);
    return saved;
  };

  const endDraft = (id: string, userId: string = ada.id) => {
    drafts.set(id, {
      id,
      userId,
      channelId: "",
      parentMessageId: null,
      text: "",
      picked: [],
      updatedAt: "",
      isOver: true,
    });
  };

  /** The drafts still in a box, as they would be listed. */
  const liveDrafts = (userId: string = ada.id) =>
    [...drafts.values()]
      .filter((draft) => !draft.isOver && draft.userId === userId)
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  /** Whether a draft's box takes a message now (`writablePlace` in `packages/db`). */
  const isWritable = ({
    channelId,
    parentMessageId,
  }: Pick<ServerDraft, "channelId" | "parentMessageId">) => {
    const parent = parentMessageId === null ? undefined : find(channelId, parentMessageId);
    return !closedChannels.has(channelId) && (parent === undefined || !isDropped(parent));
  };

  const answerDrafts = (
    method: string,
    id: string,
    channelId: string,
    body: Body,
    userId: string,
  ) => {
    if (method === "GET") {
      return json(200, {
        _tag: "MessageDraftsList",
        drafts: liveDrafts(userId)
          .filter(isWritable)
          .map(({ userId: _userId, isOver: _isOver, ...draft }) => ({
            _tag: "MessageDraft",
            ...draft,
            channelKind: "channel",
            channelName: "general",
            channelVisibility: "public",
            people: [],
            slackPeople: [],
          })),
      });
    }
    const parentMessageId =
      typeof body["parentMessageId"] === "string" ? body["parentMessageId"] : null;
    if (method === "PUT" && !isWritable({ channelId, parentMessageId })) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Not here." });
    }
    const saved =
      method === "PUT" && String(body["text"]).trim() !== ""
        ? saveDraft({
            id,
            channelId,
            userId,
            text: String(body["text"]),
            parentMessageId,
            picked: Array.isArray(body["picked"]) ? body["picked"] : [],
          })
        : null;
    if (saved === null) {
      endDraft(id, userId);
      return json(200, { _tag: "MessageDraftEnded", draftId: id });
    }
    return json(200, { _tag: "MessageDraftSaved", draftId: id, updatedAt: saved.updatedAt });
  };

  const page = (list: ReadonlyArray<MessageBody>, hasMore: boolean, channelId: string) => ({
    _tag: "MessagePage",
    messages: list,
    latestSequence: latestSequenceOf(channelId),
    latestChange,
    latestPosition: listOf(channelId).reduce((largest, m) => Math.max(largest, positionOf(m)), 0),
    hasMore,
  });

  const shown = (channelId: string) =>
    listOf(channelId)
      .filter((message) => !isDropped(message))
      .toSorted((a, b) => positionOf(a) - positionOf(b));

  const answerMessages = (
    method: string,
    url: URL,
    channelId: string,
    rest: string,
    body: Body,
    userId: string,
  ) => {
    const query = url.searchParams;
    const limit = Number(query.get("limit") ?? 50);
    if (rest === "" && method === "GET") {
      if (query.has("changedAfter")) {
        const after = Number(query.get("changedAfter"));
        const changed = listOf(channelId)
          .filter((message) => Number(message["change"] ?? 0) > after)
          .toSorted((a, b) => Number(a["change"]) - Number(b["change"]));
        return json(200, {
          _tag: "MessageChanges",
          messages: changed.slice(0, 100),
          latestChange,
          hasMore: changed.length > 100,
        });
      }
      if (query.has("afterPosition")) {
        const after = Number(query.get("afterPosition"));
        const later = shown(channelId).filter((message) => positionOf(message) > after);
        return json(200, page(later.slice(0, limit), later.length > limit, channelId));
      }
      const before = query.has("beforePosition") ? Number(query.get("beforePosition")) : Infinity;
      const main = shown(channelId).filter(
        (message) => !isPlainReply(message) && positionOf(message) < before,
      );
      return json(200, page(main.slice(-limit), main.length > limit, channelId));
    }
    if (rest === "" && method === "POST") {
      const clientMessageId = String(body["clientMessageId"]);
      if (typeof body["draftId"] === "string") {
        endDraft(body["draftId"], userId);
      }
      const saved =
        listOf(channelId).find((message) => message["clientMessageId"] === clientMessageId) ??
        add(channelId, {
          text: String(body["text"]),
          author: person(userId === ada.id ? ada : bram),
          clientMessageId,
          ...(typeof body["parentMessageId"] === "string"
            ? { parentId: body["parentMessageId"], alsoInChannel: body["alsoInChannel"] === true }
            : {}),
        });
      if (loseNextSendAnswer) {
        loseNextSendAnswer = false;
        throw new TypeError("Network request failed");
      }
      return json(200, {
        _tag: "MessageSent",
        message: saved,
        latestSequence: latestSequenceOf(channelId),
        latestPosition: positionOf(saved),
      });
    }
    const [messageId = "", action, emoji] = rest.slice(1).split("/");
    const message = find(channelId, messageId);
    if (message === undefined || (message["deletedAt"] !== null && action !== "replies")) {
      return json(404, { _tag: "MessageNotFound", message: "Not found." });
    }
    if (action === undefined && method === "PATCH") {
      const edited = touch(channelId, message, { text: body["text"], editedAt: localTime(12) });
      return json(200, { _tag: "MessageEdited", message: edited });
    }
    if (action === undefined && method === "DELETE") {
      const changed = remove(channelId, messageId);
      return json(200, { _tag: "MessageDeleted", messages: changed, change: latestChange });
    }
    if (action === "reactions") {
      const shownEmoji = decodeURIComponent(emoji ?? "");
      const existing: ReadonlyArray<unknown> = Array.isArray(message["reactions"])
        ? message["reactions"]
        : [];
      const reactions = existing.filter(
        (reaction) => !isRecord(reaction) || reaction["emoji"] !== shownEmoji,
      );
      const next =
        method === "PUT"
          ? [...reactions, { emoji: shownEmoji, count: 1, reacted: true, people: [] }]
          : reactions;
      return json(200, {
        _tag: "MessageReactionChanged",
        message: touch(channelId, message, { reactions: next }),
      });
    }
    if (action === "slack-retry") {
      touch(channelId, message, { slackNotSent: undefined, slackPending: true });
      return json(200, { _tag: "SlackSyncRetried", queued: 1 });
    }
    if (action === "replies") {
      if (isDropped(message)) {
        return json(404, { _tag: "MessageNotFound", message: "Not found." });
      }
      const replies = listOf(channelId).filter(
        (each) =>
          isRecord(each["reply"]) &&
          each["reply"]["parentMessageId"] === messageId &&
          !isDropped(each),
      );
      const before = query.has("before") ? Number(query.get("before")) : Infinity;
      const older = replies.filter((reply) => reply.sequence < before);
      return json(200, {
        _tag: "ThreadPage",
        parent: message,
        replies: older.slice(-limit),
        latestSequence: latestSequenceOf(channelId),
        latestChange,
        hasMore: older.length > limit,
      });
    }
    if (action === "thread-read") {
      const thread = message["thread"];
      const seen = Number(body["sequence"]);
      if (isRecord(thread)) {
        replace(channelId, { ...message, thread: { ...thread, lastSeenSequence: seen } });
      }
      return json(200, {
        _tag: "ThreadReadPosition",
        channelId,
        parentMessageId: messageId,
        lastSeenSequence: seen,
      });
    }
    return json(404, {});
  };

  const answer = async (method: string, url: URL, body: Body, userId: string) => {
    const path = url.pathname;
    const workspace = `/api/workspaces/${acmeWorkspace.id}`;
    if (!path.startsWith(workspace)) {
      return json(404, { _tag: "WorkspaceNotFound", message: "Not found." });
    }
    const tail = path.slice(workspace.length);
    if (tail === "/threads") {
      const base = url.searchParams.get("unreadsOnly") === "1" ? "unreads" : "all";
      const before = url.searchParams.get("beforeParentId");
      const pageBody =
        (before === null ? undefined : threadsLists.get(`${base}:${before}`)) ??
        threadsLists.get(base);
      return json(
        200,
        pageBody ?? {
          _tag: "FollowedThreadList",
          threads: [],
          hasMore: false,
          hasUnread: false,
          nextBefore: null,
        },
      );
    }
    const draft = /^(?:\/channels\/([^/]+))?\/drafts(?:\/([^/]+))?$/.exec(tail);
    if (draft !== null && keepsDrafts) {
      return answerDrafts(method, draft[2] ?? "", draft[1] ?? "", body, userId);
    }
    if (tail === "/public-channels") {
      return json(200, { _tag: "PublicChannelList", channels: publicChannels });
    }
    const channel = /^\/channels\/([^/]+)(\/.*)?$/.exec(tail);
    if (channel === null) {
      return json(404, {});
    }
    const channelId = channel[1] ?? "";
    const rest = channel[2] ?? "";
    if (rest.startsWith("/messages")) {
      return answerMessages(method, url, channelId, rest.slice("/messages".length), body, userId);
    }
    switch (`${method} ${rest}`) {
      case "POST /read":
        return json(200, {
          _tag: "ChannelReadPosition",
          channelId,
          lastReadSequence: Math.min(Number(body["sequence"]), latestSequenceOf(channelId)),
        });
      case "POST /unread": {
        const message = find(channelId, String(body["messageId"]));
        if (message === undefined) {
          return json(404, { _tag: "MessageNotFound", message: "Not found." });
        }
        return json(200, {
          _tag: "ChannelUnreadPosition",
          channelId,
          markId: body["markId"],
          lastReadSequence: message.sequence - 1,
          latestSequence: latestSequenceOf(channelId),
          unreadCount: 1,
          mentionCount: 0,
        });
      }
      case "POST /join":
        return json(200, {
          _tag: "ChannelList",
          channels: [],
          conversations: [],
          unlistedConversationIds: [],
        });
      case "GET /members":
        return json(
          200,
          channelMembers.get(channelId) ?? { _tag: "ChannelMemberList", members: [] },
        );
      case "GET /slack-people":
        return json(200, {
          _tag: "ChannelSlackPeopleList",
          slackPeople: [
            {
              id: "slack-found",
              name: `Found ${url.searchParams.get("query") ?? ""}`,
              external: false,
              company: null,
              inChannel: false,
            },
          ],
        });
      default: {
        const follow = /^\/threads\/([^/]+)\/follow$/.exec(rest);
        if (method === "PUT" && follow !== null) {
          const parent = find(channelId, follow[1] ?? "");
          if (parent === undefined || isDropped(parent)) {
            return json(404, { _tag: "MessageNotFound", message: "Not found." });
          }
          const following = body["following"] === true;
          const thread = parent["thread"];
          const seen = following && isRecord(thread) ? Number(thread["lastReplySequence"]) : 0;
          if (isRecord(thread)) {
            replace(channelId, {
              ...parent,
              thread: { ...thread, following, lastSeenSequence: seen },
            });
          }
          return json(200, {
            _tag: "ThreadFollowState",
            channelId,
            parentMessageId: parent.id,
            following,
            lastSeenSequence: seen,
          });
        }
        return json(404, {});
      }
    }
  };

  const route = async (request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
  }) => {
    if (offline) {
      throw new TypeError("Network request failed");
    }
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname}${url.search}`;
    const userId = tokens.get(request.headers["authorization"]?.replace("Bearer ", "") ?? "");
    if (userId === undefined) {
      return json(401, {});
    }
    const match = [...holding].find((prefix) => key.startsWith(prefix));
    if (match !== undefined) {
      await new Promise<void>((resolve) => {
        held.set(match, [...(held.get(match) ?? []), resolve]);
      });
    }
    const refusal = [...refusing.entries()].find(([prefix]) => key.startsWith(prefix));
    if (refusal !== undefined) {
      return refusal[1].clone();
    }
    const parsed: unknown = request.body === undefined ? {} : JSON.parse(request.body);
    const response = answer(request.method, url, isRecord(parsed) ? parsed : {}, userId);
    const answerMatch = [...holdingAnswers].find((prefix) => key.startsWith(prefix));
    if (answerMatch !== undefined) {
      await new Promise<void>((resolve) => {
        heldAnswers.set(answerMatch, [...(heldAnswers.get(answerMatch) ?? []), resolve]);
      });
    }
    return response;
  };

  return {
    route,
    messages,
    add,
    remove,
    touch,
    find,
    listOf,
    threadsLists,
    channelMembers,
    publicChannels,
    drafts,
    saveDraft,
    endDraft,
    liveDrafts,
    /** Archives a channel, or opens it again; the test tells the phone. */
    setClosed: (channelId: string, isClosed: boolean) => {
      if (isClosed) {
        closedChannels.add(channelId);
      } else {
        closedChannels.delete(channelId);
      }
    },
    /** A server from before drafts: its routes are not there. */
    keepNoDrafts: () => {
      keepsDrafts = false;
    },
    setOffline: (value: boolean) => {
      offline = value;
    },
    loseNextSendAnswer: () => {
      loseNextSendAnswer = true;
    },
    /** Holds every request whose method and path start with `prefix` until released. */
    hold: (prefix: string) => {
      holding.add(prefix);
    },
    release: (prefix: string) => {
      holding.delete(prefix);
      for (const resolve of held.get(prefix) ?? []) {
        resolve();
      }
      held.delete(prefix);
    },
    /** Computes the response now, then delays delivery until released (simulates a slow reply). */
    holdAnswer: (prefix: string) => {
      holdingAnswers.add(prefix);
    },
    releaseAnswer: (prefix: string) => {
      holdingAnswers.delete(prefix);
      for (const resolve of heldAnswers.get(prefix) ?? []) {
        resolve();
      }
      heldAnswers.delete(prefix);
    },
    refuse: (prefix: string, response: Response) => {
      refusing.set(prefix, response);
    },
    allow: (prefix: string) => {
      refusing.delete(prefix);
    },
  };
};

export type ChatServer = ReturnType<typeof chatServer>;

/** The workspace controller as the chat controllers see it, driven by the test. */
export const fakeHub = (snapshot: WorkspaceSnapshot) => {
  const participants = new Set<WorkspaceParticipant>();
  const listeners = new Set<() => void>();
  let binding: WorkspaceBinding | null = null;
  let status: LiveStatus = "connected";
  const events = {
    sent: [] as Array<LiveClientMessage>,
    viewing: [] as Array<string | null>,
    reads: [] as Array<{ channelId: string; lastReadSequence: number }>,
    unreads: [] as Array<{ channelId: string; lastReadSequence: number }>,
    pinnedCounts: [] as Array<{ channelId: string; pinnedCount: number }>,
    refreshes: 0,
  };
  const hub = {
    snapshot,
    events,
    attach: (participant: WorkspaceParticipant) => {
      participants.add(participant);
      participant.bind(binding);
      participant.liveStatus(status);
      return () => {
        participants.delete(participant);
      };
    },
    getSnapshot: () => hub.snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Changes the workspace's lists, as a refresh or a notice would, and tells subscribers. */
    setSnapshot: (change: Partial<WorkspaceSnapshot>) => {
      hub.snapshot = { ...hub.snapshot, ...change };
      for (const listener of listeners) {
        listener();
      }
    },
    sendLive: (message: LiveClientMessage) => {
      if (status !== "connected") {
        return false;
      }
      events.sent.push(message);
      return true;
    },
    setViewing: (channelId: string) => {
      events.viewing.push(channelId);
    },
    stopViewing: () => {
      events.viewing.push(null);
    },
    noteChannelRead: (channelId: string, lastReadSequence: number) => {
      events.reads.push({ channelId, lastReadSequence });
    },
    noteChannelUnread: (channelId: string, position: { readonly lastReadSequence: number }) => {
      events.unreads.push({ channelId, lastReadSequence: position.lastReadSequence });
    },
    refresh: () => {
      events.refreshes += 1;
      return Promise.resolve();
    },
    setPinnedCount: (channelId: string, pinnedCount: number) => {
      events.pinnedCounts.push({ channelId, pinnedCount });
    },
    bind: (next: WorkspaceBinding | null) => {
      binding = next;
      for (const participant of participants) {
        participant.bind(next);
      }
    },
    emit: (notice: LiveNotice) => {
      for (const participant of participants) {
        participant.heard(notice);
      }
    },
    setStatus: (next: LiveStatus) => {
      status = next;
      for (const participant of participants) {
        participant.liveStatus(next);
      }
    },
  };
  return hub;
};

/** A workspace snapshot with general and the given read state, for the hub. */
export const workspaceSnapshot = (change: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot => ({
  accountId: ada.id,
  workspaceId: acmeWorkspace.id,
  status: "ready",
  channels: [{ ...generalChannel }],
  conversations: [],
  hiddenConversations: [],
  readState: new Map(),
  notify: new Map(),
  members: [],
  live: { status: "connected", presence: new Map(), presenceKnown: false, typing: new Map() },
  problem: null,
  ...change,
});

export const adaInAcme: WorkspaceBinding = {
  accountId: ada.id,
  workspaceId: acmeWorkspace.id,
  token: "ada-token",
};

const realTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

/** The chat services over `server`, a real SQLite cache and a fake hub. */
export const chatSetup = async (
  options: {
    readonly server?: ChatServer;
    readonly cache?: CacheDb;
    readonly snapshot?: WorkspaceSnapshot;
    readonly files?: FilePlatform;
    readonly setTimer?: SetTimer;
    /** Routes tried before the chat server's: an answer, or `undefined` to pass the request on. */
    readonly routes?: (request: Parameters<FakeRoute>[0]) => ReturnType<FakeRoute> | undefined;
  } = {},
) => {
  const server = options.server ?? chatServer();
  const cache =
    options.cache ?? (await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:"))));
  const { fetch, requests } = fakeFetch(
    (request) => options.routes?.(request) ?? server.route(request),
  );
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch,
    sleep: noWait,
    getRetries: 0,
  });
  const hub = fakeHub(options.snapshot ?? workspaceSnapshot());
  let ids = 0;
  let clock = Date.parse(localTime(13));
  const sessionEnded: Array<string> = [];
  const newId = () => {
    ids += 1;
    return uuidOf(ids, 9);
  };
  const setTimer = options.setTimer ?? realTimer;
  const queue = createSendQueue({
    api,
    cache: () => cache,
    now: () => clock,
    newId,
    setTimer,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  hub.attach(queue);
  const activity = fakeAppActivity();
  const drafts = createDraftsController({
    api,
    cache: () => cache,
    now: () => clock,
    newId,
    setTimer,
    appActivity: activity.activity,
    queue,
    workspace: hub,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  drafts.start();
  const filePlatform = options.files ?? noFilePlatform;
  const uploads = createUploadController({
    api,
    cache: () => cache,
    newId,
    platform: filePlatform.upload,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  hub.attach(uploads);
  const files = createFileAccess({ api, platform: filePlatform.transfer });
  hub.attach(files);
  const services: ChatServices = {
    api,
    cache: () => cache,
    now: () => clock,
    newId,
    workspace: hub,
    queue,
    drafts,
    uploads,
    files,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
    workspaceRole: () => "owner",
    setTimer,
    savedMarks: createSavedMarks(),
    reminderSettled: () => undefined,
  };
  return {
    server,
    cache,
    requests,
    hub,
    queue,
    drafts,
    activity,
    uploads,
    files,
    services,
    sessionEnded,
    advance: (ms: number) => {
      clock += ms;
    },
    /** The requests made so far whose method and path start with `prefix`. */
    asked: (prefix: string) =>
      requests.filter((request) =>
        `${request.method} ${request.url.slice(serverOrigin.length)}`.startsWith(prefix),
      ),
  };
};

/** The JSON body a request sent, as a record. */
export const sentBody = (body: string | undefined): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(body ?? "{}");
  return isRecord(parsed) ? parsed : {};
};

export const generalPath = `/api/workspaces/${acmeWorkspace.id}/channels/${generalChannel.id}`;
