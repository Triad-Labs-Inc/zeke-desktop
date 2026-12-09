import { createApiClient } from "../src/lib/apiClient.ts";
import { isRecord } from "../src/lib/wire.ts";
import { adaInAcme, fakeHub, workspaceSnapshot } from "./chatServer.ts";
import { localTime, person, uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  fakeFetch,
  json,
  noWait,
  type RecordedRequest,
} from "./fakes.ts";
import { generalChannel, grace } from "./shellSamples.ts";

/**
 * Inbox items as the server writes them (the encoded JSON of `Inbox.ts`),
 * with synthetic people only, and a fake of the Inbox routes.
 */

type Body = Record<string, unknown>;

const place = {
  channelId: generalChannel.id,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
} as const;

/** The minute of the hour an item of number `n` happened at: higher `n` is newer. */
const at = (n: number) => localTime(10, n);

export const mentionItem = (n: number, change: Body = {}): Body => ({
  _tag: "InboxMention",
  itemKey: `mention:${uuidOf(n, 5)}`,
  activityAt: at(n),
  isUnread: true,
  ...place,
  messageId: uuidOf(n, 5),
  sequence: n,
  parentMessageId: null,
  mentionKind: "direct",
  author: person(bram),
  slackAuthor: null,
  excerpt: `Hi <@${ada.id}>, look at ${n}`,
  excerptCut: false,
  createdAt: at(n),
  fileCount: 0,
  ...change,
});

export const threadItem = (n: number, change: Body = {}): Body => ({
  _tag: "InboxThread",
  itemKey: `thread:${uuidOf(n, 6)}`,
  activityAt: at(n),
  isUnread: true,
  ...place,
  parentMessageId: uuidOf(n, 6),
  parentSequence: n,
  parentAuthor: person(ada),
  parentSlackAuthor: null,
  parentExcerpt: `Plan ${n}`,
  parentExcerptCut: false,
  parentCreatedAt: localTime(9, n),
  parentFileCount: 0,
  replyCount: 2,
  lastReplyAt: at(n),
  lastReplySequence: n + 7,
  lastSeenSequence: n + 6,
  recentRepliers: [{ userId: bram.id, name: bram.name }],
  latestReply: {
    messageId: uuidOf(n + 7, 6),
    sequence: n + 7,
    author: person(bram),
    slackAuthor: null,
    excerpt: "Sounds good",
    excerptCut: false,
    createdAt: at(n),
    fileCount: 0,
  },
  ...change,
});

export const reactionItem = (n: number, change: Body = {}): Body => ({
  _tag: "InboxReaction",
  itemKey: `reaction:${uuidOf(n, 7)}`,
  activityAt: at(n),
  isUnread: true,
  ...place,
  messageId: uuidOf(n, 7),
  messageSequence: n,
  parentMessageId: null,
  messageExcerpt: "Shipped it",
  messageExcerptCut: false,
  messageFileCount: 0,
  emojis: [
    { emoji: "🎉", count: 2 },
    { emoji: "👍", count: 1 },
  ],
  reactors: [
    { userId: bram.id, name: bram.name },
    { userId: grace.id, name: grace.name },
  ],
  totalReactorCount: 2,
  lastReactedAt: at(n),
  ...change,
});

export const inboxPage = (
  items: ReadonlyArray<Body>,
  unreadCount: number,
  nextBefore: { readonly activityAt: string; readonly itemKey: string } | null = null,
): Body => ({
  _tag: "InboxPage",
  items,
  hasMore: nextBefore !== null,
  nextBefore,
  unreadCount,
});

export const inboxPath = `/api/workspaces/${acmeWorkspace.id}/inbox`;

/**
 * The Inbox routes over pages the test sets, keyed by the query after
 * `inbox` ("" for the first page of everything), with switches to hold or
 * refuse a route.
 */
export const inboxServer = () => {
  const pages = new Map<string, Body>();
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const refusing = new Map<string, Response>();
  let unreadCount = 0;

  const answer = (request: RecordedRequest, path: string): Response => {
    if (request.headers["authorization"] === undefined) {
      return json(401, {});
    }
    if (request.method === "GET" && path.startsWith(inboxPath)) {
      const query = path.slice(inboxPath.length).replace(/^\?/, "");
      return json(200, pages.get(query) ?? inboxPage([], unreadCount));
    }
    if (request.method === "POST" && path === `${inboxPath}/read`) {
      const parsed: unknown = JSON.parse(request.body ?? "{}");
      const body = isRecord(parsed) ? parsed : {};
      unreadCount = Math.max(0, unreadCount - 1);
      return json(200, {
        _tag: "InboxItemRead",
        kind: body["kind"],
        channelId: body["channelId"],
        messageId: body["messageId"],
        unreadCount,
      });
    }
    if (request.method === "POST" && path === `${inboxPath}/mark-all-read`) {
      unreadCount = 0;
      return json(200, {
        _tag: "InboxMarkedAllRead",
        markedAllReadAt: "2026-12-09T12:00:00.123456Z",
        unreadCount: 0,
      });
    }
    return json(404, {});
  };

  const route = async (request: RecordedRequest): Promise<Response> => {
    const path = request.url.slice("https://work.zeke.so".length);
    const key = `${request.method} ${path}`;
    const refusal = [...refusing.entries()].find(([prefix]) => key.startsWith(prefix));
    const hold = [...holding].find((prefix) => key.startsWith(prefix));
    if (hold !== undefined) {
      await new Promise<void>((resolve) => {
        held.set(hold, [...(held.get(hold) ?? []), resolve]);
      });
    }
    return refusal === undefined ? answer(request, path) : refusal[1].clone();
  };

  return {
    route,
    pages,
    setUnreadCount: (count: number) => {
      unreadCount = count;
    },
    hold: (prefix: string) => {
      holding.add(prefix);
    },
    /** Answers every held request of `prefix`, and stops holding it. */
    release: (prefix: string) => {
      holding.delete(prefix);
      for (const resolve of held.get(prefix) ?? []) {
        resolve();
      }
      held.delete(prefix);
    },
    refuse: (prefix: string, response: Response) => {
      refusing.set(prefix, response);
    },
    allow: (prefix: string) => {
      refusing.delete(prefix);
    },
  };
};

/** The Inbox's services over `server`, with a fake hub the test binds and drives. */
export const inboxSetup = (server = inboxServer()) => {
  const { fetch, requests } = fakeFetch(server.route);
  const api = createApiClient({
    serverOrigin: "https://work.zeke.so",
    scheme: "zeke-mobile",
    fetch,
    sleep: noWait,
    getRetries: 0,
  });
  const hub = fakeHub(workspaceSnapshot());
  const sessionEnded: Array<string> = [];
  return {
    server,
    api,
    hub,
    requests,
    sessionEnded,
    binding: adaInAcme,
    onSessionEnded: (accountId: string) => sessionEnded.push(accountId),
    asked: (prefix: string) =>
      requests.filter((request) =>
        `${request.method} ${request.url.slice("https://work.zeke.so".length)}`.startsWith(prefix),
      ),
  };
};
