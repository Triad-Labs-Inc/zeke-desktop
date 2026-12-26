import { Schema } from "effect";
import { json, requestUrl, type FakeServer } from "./accountsFakes.ts";
import { savedItem, type SavedItemEncoded } from "./savedItemFixtures.ts";

export { savedItem };

/** What a save's or a change's JSON body says, as the routes read it. */
const decodeChange = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      remindAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
      status: Schema.optionalKey(Schema.Literals(["in_progress", "archived", "completed"])),
    }),
  ),
);

const statusOf = (text: string | null) =>
  text === "archived" || text === "completed" ? text : "in_progress";

/**
 * Pins' and saved items' routes on the fake server: `GET …/pins` answers
 * `pins`; `PUT`/`DELETE …/messages/<id>/pin` answer `pinnedCount` (or 409
 * `PinLimitReached` with `pinLimit`); `GET …/saved` answers `saved` of the
 * asked status (and only reminders with `remindersOnly=1`), with counts;
 * `PUT`/`DELETE …/messages/<id>/save` save and unsave; `PATCH` and `DELETE
 * …/saved/<id>` change and remove. Each request is recorded in
 * `server.requests`, and the list's queries in `listQueries`.
 */
export const installPinsAndSavedRoutes = (server: FakeServer) => {
  const routes = {
    pins: [] as Array<unknown>,
    pinnedCount: 0,
    pinLimit: false,
    saved: [] as Array<SavedItemEncoded>,
    dueCount: 0,
    listQueries: [] as Array<URLSearchParams>,
    nextSavedId: 1,
  };
  const counts = () => ({
    inProgress: routes.saved.filter((item) => item.status === "in_progress").length,
    archived: routes.saved.filter((item) => item.status === "archived").length,
    completed: routes.saved.filter((item) => item.status === "completed").length,
    due: routes.dueCount,
  });
  const dueCountBody = () => ({
    _tag: "SavedItemsDueCount",
    dueCount: routes.dueCount,
    inProgressCount: counts().inProgress,
  });
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const path = url.pathname;
    const pins = /^\/api\/workspaces\/[^/]+\/channels\/([^/]+)\/pins$/.exec(path);
    const pin = /^\/api\/workspaces\/[^/]+\/channels\/([^/]+)\/messages\/([^/]+)\/pin$/.exec(path);
    const save = /^\/api\/workspaces\/[^/]+\/channels\/([^/]+)\/messages\/([^/]+)\/save$/.exec(
      path,
    );
    const list = /^\/api\/workspaces\/[^/]+\/saved$/.exec(path);
    const one = /^\/api\/workspaces\/[^/]+\/saved\/([^/]+)$/.exec(path);
    if (pins === null && pin === null && save === null && list === null && one === null) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path, headers, body });
    const token = headers["authorization"]?.replace(/^Bearer /, "");
    if (token === undefined || server.sessions.get(token) === undefined) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    if (pins !== null) {
      return json(200, {
        _tag: "PinnedMessagesList",
        items: routes.pins,
        totalCount: routes.pinnedCount,
        nextCursor: null,
      });
    }
    if (pin !== null) {
      if (routes.pinLimit && method === "PUT") {
        return json(409, { _tag: "PinLimitReached", message: "Too many." });
      }
      routes.pinnedCount = Math.max(0, routes.pinnedCount + (method === "PUT" ? 1 : -1));
      return json(200, {
        _tag: "PinMessageResult",
        pinned: method === "PUT",
        pinnedCount: routes.pinnedCount,
        pin:
          method === "PUT"
            ? {
                pinnedByUserId: "adaUserId0000000000000000000000a",
                pinnedByName: "Ada",
                pinnedAt: "2026-12-21T10:00:00.000Z",
              }
            : null,
      });
    }
    if (save !== null) {
      const [, channelId = "", messageId = ""] = save;
      if (method === "PUT") {
        const remindAt = body === undefined ? null : (decodeChange(body).remindAt ?? null);
        const held = routes.saved.find((item) => item.messageId === messageId);
        const item = savedItem(
          held?.id ?? `0000000${routes.nextSavedId++}-0000-4000-8000-000000000000`,
          messageId,
          channelId,
          {
            remindAt,
          },
        );
        routes.saved = [...routes.saved.filter((each) => each.id !== item.id), item];
        return json(200, item);
      }
      routes.saved = routes.saved.filter((item) => item.messageId !== messageId);
      return json(200, dueCountBody());
    }
    if (list !== null) {
      routes.listQueries.push(url.searchParams);
      const status = statusOf(url.searchParams.get("status"));
      const remindersOnly = url.searchParams.get("remindersOnly") === "1";
      const filtered = routes.saved.filter(
        (item) => item.status === status && (!remindersOnly || item.remindAt !== null),
      );
      const rawLimit = Number(url.searchParams.get("limit") ?? "50");
      const pageLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      const offset = Number(url.searchParams.get("cursor") ?? "0");
      const start = Number.isFinite(offset) && offset >= 0 ? offset : 0;
      const page = filtered.slice(start, start + pageLimit);
      const nextCursor = start + pageLimit < filtered.length ? String(start + pageLimit) : null;
      return json(200, {
        _tag: "SavedItemsList",
        items: page,
        counts: counts(),
        nextCursor,
      });
    }
    const savedItemId = one?.[1] ?? "";
    const held = routes.saved.find((item) => item.id === savedItemId);
    if (held === undefined) {
      return json(404, { _tag: "SavedItemNotFound", message: "Not yours." });
    }
    if (method === "PATCH") {
      const change = decodeChange(body ?? "{}");
      const next: SavedItemEncoded = {
        ...held,
        ...change,
        // As the server: another reminder has not fired yet.
        ...(change.remindAt === undefined ? {} : { remindedAt: null }),
      };
      routes.saved = routes.saved.map((item) => (item.id === held.id ? next : item));
      return json(200, next);
    }
    routes.saved = routes.saved.filter((item) => item.id !== held.id);
    return json(200, dueCountBody());
  };
  return routes;
};
