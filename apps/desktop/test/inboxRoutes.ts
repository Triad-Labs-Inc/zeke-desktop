import { json, requestUrl, type FakeServer } from "./accountsFakes.ts";
import type { InboxItemEncoded as Encoded } from "./inboxFakes.ts";

const kinds = {
  InboxMention: "mention",
  InboxThread: "thread",
  InboxReaction: "reaction",
  InboxDocComment: "doc_comment",
  InboxDocPublicLink: "doc_public_link",
  InboxSavedReminder: "saved_reminder",
} as const satisfies Record<Encoded["_tag"], string>;

/** What an item's kind is, as the read route names it. */
const kindOf = (item: Encoded) => kinds[item["_tag"]];

/**
 * The Inbox's routes on the fake server: `GET …/inbox` answers `items`,
 * which the test sets, filtered by `filter` and `unreadsOnly` and paged
 * by `limit` and the cursor as the real server does, with the unread
 * count of them all; `POST …/inbox/read` (by message, or a doc comment
 * by its comment) and `…/mark-all-read` mark them read. `fail` answers 500 to the list, `failMarks` to the marks. Each
 * request is recorded in `server.requests` like any other, and the list's
 * queries in `listQueries` too.
 */
export const installInboxRoutes = (server: FakeServer) => {
  const routes = {
    items: [] as Array<Encoded>,
    fail: false,
    failMarks: false,
    /** A server from before saved reminders in the Inbox: refuses a query that asks for them. */
    beforeReminders: false,
    /** Refuses every request, however it is asked. */
    refuse: false,
    listQueries: [] as Array<URLSearchParams>,
  };
  const unreadCount = () => routes.items.filter((item) => item.isUnread).length;
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const match = /^\/api\/workspaces\/[^/]+\/inbox(\/read|\/mark-all-read)?$/.exec(url.pathname);
    if (match === null) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    const token = headers["authorization"]?.replace(/^Bearer /, "");
    if (token === undefined || server.sessions.get(token) === undefined) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    const action = match[1];
    if (
      routes.refuse ||
      (routes.beforeReminders && url.searchParams.has("includeSavedReminders"))
    ) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "No." });
    }
    if (action === undefined && method === "GET") {
      routes.listQueries.push(url.searchParams);
      if (routes.fail) {
        return json(500, { _tag: "Unavailable", message: "Not now." });
      }
      const filter = url.searchParams.get("filter") ?? "all";
      const unreadsOnly = url.searchParams.get("unreadsOnly") === "1";
      const limit = Number(url.searchParams.get("limit") ?? "30");
      const beforeKey = url.searchParams.get("beforeItemKey");
      // As the server: doc items only for a build that asks for them.
      const includeDocs = url.searchParams.get("includeDocs") === "1";
      const includePublicDocLinks = url.searchParams.get("includePublicDocLinks") === "1";
      const kept = routes.items.filter(
        (item) =>
          (includeDocs || item["_tag"] !== "InboxDocComment") &&
          (includePublicDocLinks || item["_tag"] !== "InboxDocPublicLink") &&
          (url.searchParams.has("includeSavedReminders") ||
            item["_tag"] !== "InboxSavedReminder") &&
          (filter === "all" || `${kindOf(item)}s` === filter) &&
          (!unreadsOnly || item.isUnread),
      );
      const start =
        beforeKey === null ? 0 : kept.findIndex((item) => item.itemKey === beforeKey) + 1;
      const page = kept.slice(start, start + limit);
      const hasMore = start + limit < kept.length;
      const last = page.at(-1);
      return json(200, {
        _tag: "InboxPage",
        items: page,
        hasMore,
        nextBefore:
          hasMore && last !== undefined
            ? { activityAt: last.activityAt, itemKey: last.itemKey }
            : null,
        unreadCount: unreadCount(),
      });
    }
    if (method !== "POST") {
      return answering(input, init);
    }
    if (routes.failMarks) {
      return json(500, { _tag: "Unavailable", message: "Not now." });
    }
    if (action === "/read") {
      const request: unknown = JSON.parse(body ?? "{}");
      if (
        typeof request === "object" &&
        request !== null &&
        "kind" in request &&
        request.kind === "doc_comment" &&
        "docId" in request &&
        "commentId" in request &&
        typeof request.docId === "string" &&
        typeof request.commentId === "string"
      ) {
        const { docId, commentId } = request;
        const key = `doc_comment:${commentId}`;
        routes.items = routes.items.map((item) =>
          item.itemKey === key ? { ...item, isUnread: false } : item,
        );
        return json(200, {
          _tag: "InboxItemRead",
          kind: "doc_comment",
          docId,
          commentId,
          unreadCount: unreadCount(),
        });
      }
      if (
        typeof request === "object" &&
        request !== null &&
        "kind" in request &&
        request.kind === "doc_public_link" &&
        "docId" in request &&
        typeof request.docId === "string"
      ) {
        const { docId } = request;
        const key = `doc_public_link:${docId}`;
        routes.items = routes.items.map((item) =>
          item.itemKey === key ? { ...item, isUnread: false } : item,
        );
        return json(200, {
          _tag: "InboxItemRead",
          kind: "doc_public_link",
          docId,
          unreadCount: unreadCount(),
        });
      }
      if (
        typeof request !== "object" ||
        request === null ||
        !("kind" in request) ||
        !("messageId" in request) ||
        !("channelId" in request) ||
        typeof request.kind !== "string" ||
        typeof request.messageId !== "string" ||
        typeof request.channelId !== "string"
      ) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "No." });
      }
      const { kind, messageId, channelId } = request;
      const key = `${kind}:${messageId}`;
      routes.items = routes.items.map((item) =>
        item.itemKey === key ? { ...item, isUnread: false } : item,
      );
      return json(200, {
        _tag: "InboxItemRead",
        kind,
        channelId,
        messageId,
        unreadCount: unreadCount(),
      });
    }
    routes.items = routes.items.map((item) => ({ ...item, isUnread: false }));
    return json(200, {
      _tag: "InboxMarkedAllRead",
      markedAllReadAt: "2026-12-07T12:00:00.000Z",
      unreadCount: 0,
    });
  };
  return routes;
};
