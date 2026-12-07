import type { FollowedThreadItem } from "@zeke/shared";
import { json, requestUrl, type FakeServer } from "./accountsFakes.ts";
import type { installMessageRoutes } from "./messagesFakes.ts";

/**
 * The followed threads' routes on the fake server, beside the messages'
 * (`installMessageRoutes`):
 *
 * - `PUT …/threads/<parentMessageId>/follow` follows through the seen
 *   positions the messages' fake keeps (a reader follows a thread they
 *   wrote or hold a position in): a follow sets the position at the last
 *   reply, an unfollow drops it. A thread the reader wrote stays followed,
 *   so tests unfollow one written by someone else.
 * - `GET /api/workspaces/<id>/threads` answers `threads`, which the test
 *   sets, newest last reply first, filtered by `unreadsOnly` (`hasNew`)
 *   and paged by `limit` and the cursor, as the real server does; `fail`
 *   answers 500 instead.
 *
 * Each request is recorded in `server.requests` like any other, and the
 * list's queries in `listQueries` too.
 */
export const installFollowedThreadRoutes = (
  server: FakeServer,
  messageRoutes: ReturnType<typeof installMessageRoutes>,
) => {
  const routes = {
    threads: [] as Array<typeof FollowedThreadItem.Encoded>,
    fail: false,
    listQueries: [] as Array<URLSearchParams>,
  };
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const follow = /^\/api\/workspaces\/[^/]+\/channels\/([^/]+)\/threads\/([^/]+)\/follow$/.exec(
      url.pathname,
    );
    const list = /^\/api\/workspaces\/[^/]+\/threads$/.exec(url.pathname);
    if ((follow === null || method !== "PUT") && (list === null || method !== "GET")) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    const token = headers["authorization"]?.replace(/^Bearer /, "");
    const userId = token === undefined ? undefined : server.sessions.get(token)?.id;
    if (userId === undefined) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    if (follow !== null) {
      const [, channelId = "", parentMessageId = ""] = follow;
      const parent = messageRoutes
        .messagesOf(decodeURIComponent(channelId))
        .find((message) => message.id === decodeURIComponent(parentMessageId));
      if (parent === undefined) {
        return json(404, { _tag: "MessageNotFound", message: "No such message." });
      }
      const request: unknown = JSON.parse(body ?? "{}");
      const following =
        typeof request === "object" &&
        request !== null &&
        "following" in request &&
        request.following === true;
      const key = JSON.stringify([parent.id, userId]);
      if (following) {
        messageRoutes.setSeen(
          parent.id,
          userId,
          messageRoutes.repliesOf(parent).at(-1)?.sequence ?? 0,
        );
      } else {
        messageRoutes.seenPositions.delete(key);
      }
      return json(200, {
        _tag: "ThreadFollowState",
        channelId: parent.channelId,
        parentMessageId: parent.id,
        following: following || parent.author?.id === userId,
        lastSeenSequence: messageRoutes.seenPositions.get(key) ?? 0,
      });
    }
    routes.listQueries.push(url.searchParams);
    if (routes.fail) {
      return json(500, { _tag: "Unavailable", message: "Not now." });
    }
    const unreadsOnly = url.searchParams.get("unreadsOnly") === "1";
    const limit = Number(url.searchParams.get("limit") ?? "30");
    const beforeId = url.searchParams.get("beforeParentId");
    const candidates = routes.threads.filter((thread) => !unreadsOnly || thread.hasNew);
    const start =
      beforeId === null
        ? 0
        : candidates.findIndex((thread) => thread.parentMessageId === beforeId) + 1;
    const page = candidates.slice(start, start + limit);
    const hasMore = start + limit < candidates.length;
    const last = page.at(-1);
    return json(200, {
      _tag: "FollowedThreadList",
      threads: page,
      hasMore,
      hasUnread: routes.threads.some((thread) => thread.hasNew),
      nextBefore:
        hasMore && last !== undefined
          ? { lastReplyAt: last.lastReplyAt, parentMessageId: last.parentMessageId }
          : null,
    });
  };
  return routes;
};
