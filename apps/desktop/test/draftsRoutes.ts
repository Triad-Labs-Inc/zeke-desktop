import { Schema } from "effect";
import { type FakeServer, json, requestUrl } from "./accountsFakes.ts";

const decodeSave = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      text: Schema.String,
      parentMessageId: Schema.optionalKey(Schema.String),
      picked: Schema.optionalKey(Schema.Array(Schema.Any)),
    }),
  ),
);
const decodeSend = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ draftId: Schema.optionalKey(Schema.String) })),
);

export interface DraftOnServer {
  readonly id: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly picked: ReadonlyArray<unknown>;
  readonly updatedAt: string;
}

/**
 * Drafts on the fake server, by the rules in `MessageDrafts.ts` of
 * `@zeke/shared`: one per box, and an id that was sent or deleted is over
 * for good. `calls` has every call in order, a send too, as "save hello".
 * `isOld` makes it a server from before drafts; `refuseSaves` answers a
 * save with that status and tag; `hold` keeps the calls it picks waiting.
 */
export const installDraftRoutes = (server: FakeServer) => {
  const routes = {
    drafts: [] as Array<DraftOnServer>,
    ended: new Set<string>(),
    calls: [] as Array<string>,
    isOld: false,
    refuseSaves: undefined as { readonly status: number; readonly tag: string } | undefined,
    /** The status a delete is refused with, with nothing that says why. */
    refuseDeletes: undefined as number | undefined,
    /** A list holds what there was as it was asked for, not as its answer goes out. */
    listsEarly: false,
    hold: undefined as ((call: string) => Promise<void> | undefined) | undefined,
    /** Keeps the answer of a save waiting, once the server took it. */
    holdAnswer: undefined as Promise<void> | undefined,
    saves: 0,
    end: (draftId: string) => {
      routes.ended.add(draftId);
      routes.drafts = routes.drafts.filter(({ id }) => id !== draftId);
    },
    /** A save from another device. */
    save: (
      draft: Omit<DraftOnServer, "updatedAt" | "picked"> & { picked?: ReadonlyArray<unknown> },
    ): DraftOnServer => {
      routes.saves += 1;
      const saved = {
        picked: [],
        ...draft,
        updatedAt: new Date(Date.UTC(2026, 0, 1) + routes.saves * 1000).toISOString(),
      };
      routes.drafts = [
        ...routes.drafts.filter(
          (each) =>
            each.id !== draft.id &&
            (each.channelId !== draft.channelId || each.parentMessageId !== draft.parentMessageId),
        ),
        saved,
      ];
      return saved;
    },
  };
  const answering = server.answer;
  server.answer = async (input, init) => {
    const method = init?.method ?? "GET";
    const { pathname } = requestUrl(input);
    const body = typeof init?.body === "string" ? init.body : undefined;
    const isSend = method === "POST" && /\/channels\/[^/]+\/messages$/.test(pathname);
    const list = /^\/api\/workspaces\/[^/]+\/drafts$/.test(pathname);
    const one = /^\/api\/workspaces\/[^/]+\/drafts\/([^/]+)$/.exec(pathname);
    const box = /^\/api\/workspaces\/[^/]+\/channels\/([^/]+)\/drafts\/([^/]+)$/.exec(pathname);
    if ((!isSend && !list && one === null && box === null) || server.mode !== "up") {
      return answering(input, init);
    }
    if (isSend) {
      const { draftId } = decodeSend(body);
      const call = draftId === undefined ? "send" : "send with its draft";
      routes.calls.push(call);
      await routes.hold?.(call);
      const answer = await answering(input, init);
      if (answer.ok && draftId !== undefined && !routes.isOld) {
        routes.end(draftId);
      }
      return answer;
    }
    if (routes.isOld) {
      routes.calls.push("not known");
      return new Response("Not found", { status: 404 });
    }
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    if (token === undefined || !server.sessions.has(token)) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    if (list) {
      routes.calls.push("list");
      const before = routes.drafts;
      await routes.hold?.("list");
      return json(200, {
        _tag: "MessageDraftsList",
        drafts: (routes.listsEarly ? before : routes.drafts).map((draft) => ({
          _tag: "MessageDraft",
          channelKind: "channel",
          channelName: "general",
          channelVisibility: "public",
          people: [],
          slackPeople: [],
          ...draft,
        })),
      });
    }
    if (one !== null) {
      const draftId = one[1] ?? "";
      routes.calls.push("delete");
      if (routes.refuseDeletes !== undefined) {
        return new Response("Not now", { status: routes.refuseDeletes });
      }
      routes.end(draftId);
      return json(200, { _tag: "MessageDraftEnded", draftId });
    }
    const [, channelId = "", draftId = ""] = box ?? [];
    const { text, parentMessageId, picked } = decodeSave(body);
    const call = `save ${text}`;
    routes.calls.push(call);
    await routes.hold?.(call);
    if (routes.refuseSaves !== undefined) {
      const { status, tag } = routes.refuseSaves;
      return json(status, { _tag: tag, message: "No." });
    }
    if (routes.ended.has(draftId)) {
      return json(200, { _tag: "MessageDraftEnded", draftId });
    }
    const saved = routes.save({
      id: draftId,
      channelId,
      parentMessageId: parentMessageId ?? null,
      text,
      ...(picked === undefined ? {} : { picked }),
    });
    await routes.holdAnswer;
    return json(200, { _tag: "MessageDraftSaved", draftId, updatedAt: saved.updatedAt });
  };
  return routes;
};
