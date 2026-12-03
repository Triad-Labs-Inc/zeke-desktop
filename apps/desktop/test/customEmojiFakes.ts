import {
  type CustomEmojiView,
  type SlackEmojiImportReadiness,
  type WorkspaceRole,
} from "@zeke/shared";
import { customEmojiImageOf } from "@zeke/shared/customEmojiImages";
import { customEmojiNameProblem, maxCustomEmoji } from "@zeke/shared/customEmojiNames";
import { Effect, Layer } from "effect";
import { CustomEmoji, CustomEmojiListener } from "../src/main/customEmoji/CustomEmoji.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import {
  type FakeServer,
  json,
  requestUrl,
  scheme,
  settle,
  type TestWorld,
} from "./accountsFakes.ts";
import {
  type AccountsOptions,
  serverAddressOf,
  workspacesLayer,
  type WorkspacesWorld,
} from "./workspacesFakes.ts";

/**
 * The custom emoji routes on the fake server (`accountsFakes.ts`), with
 * the real server's rules (`emojiRoutes.ts` there): sign-in and
 * membership first, then the content type and body, then the role; an
 * image refused by its bytes (`customEmojiImageOf`); a name taken by an
 * emoji's own name or alias. Also a stand-in for the window's listener.
 */

export interface FakeEmoji {
  readonly id: string;
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly animated: boolean;
  readonly source: "zeke" | "slack";
  readonly addedByUserId: string | null;
  readonly bytes: Uint8Array;
}

const addedAt = "2026-12-02T10:00:00.000Z";

const runsWorkspace = (role: WorkspaceRole | undefined) => role === "owner" || role === "admin";

export const installCustomEmojiRoutes = (server: FakeServer) => {
  const emoji = new Map<string, Array<FakeEmoji>>();
  let made = 0;
  const routes = {
    emoji,
    /** Where each asker stands for an import, per workspace (owners and admins only). */
    readiness: new Map<string, SlackEmojiImportReadiness>(),
    /** The last import per workspace, as `run` answers it. */
    runs: new Map<string, unknown>(),
    /** A refusal the import start answers with, by its tag, while set. */
    importRefusal: undefined as
      | undefined
      | {
          readonly status: number;
          readonly tag: string;
          readonly fields?: Record<string, unknown>;
        },
    /** Image reads, by emoji id. */
    imageReads: [] as Array<string>,
    /** Adds an emoji as if added before; returns its id. */
    add(workspaceId: string, added: Omit<FakeEmoji, "id">) {
      made += 1;
      const id = `00000000-0000-4000-9000-${String(made).padStart(12, "0")}`;
      emoji.set(workspaceId, [{ ...added, id }, ...(emoji.get(workspaceId) ?? [])]);
      return id;
    },
  };

  const emojiView = (workspaceId: string, one: FakeEmoji, userId: string) => {
    const workspace = server.workspaces.find((candidate) => candidate.id === workspaceId);
    const role = workspace?.roles.get(userId);
    const adder = one.addedByUserId === null ? undefined : workspace?.people.get(one.addedByUserId);
    return {
      id: one.id,
      name: one.name,
      aliases: one.aliases,
      animated: one.animated,
      width: 64,
      height: 64,
      source: one.source,
      addedBy: adder === undefined ? null : { userId: adder.id, name: adder.name },
      addedAt,
      canRemove: runsWorkspace(role) || (one.addedByUserId === userId && role !== "guest"),
    };
  };

  const importView = (workspaceId: string, role: WorkspaceRole | undefined) => ({
    _tag: "SlackEmojiImport",
    canImport: runsWorkspace(role),
    readiness: runsWorkspace(role) ? (routes.readiness.get(workspaceId) ?? "ready") : null,
    run: routes.runs.get(workspaceId) ?? null,
  });

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match = /^\/api\/workspaces\/([^/]+)\/emoji(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(
      url.pathname,
    );
    if (match === null) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    server.requests.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      headers,
      body: undefined,
    });
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const [, workspaceId = "", item, part] = match;
    const workspace = server.workspaces.find((candidate) => candidate.id === workspaceId);
    const role = workspace?.roles.get(user.id);
    if (workspace === undefined || role === undefined) {
      return json(404, { _tag: "WorkspaceNotFound", message: "No." });
    }
    const list = emoji.get(workspaceId) ?? [];
    const method = init?.method ?? "GET";
    if (item === undefined && method === "GET") {
      return json(200, {
        _tag: "CustomEmojiList",
        emoji: list.map((one) => emojiView(workspaceId, one, user.id)),
        limit: maxCustomEmoji,
        canAdd: role !== "guest",
        canImport: runsWorkspace(role),
      });
    }
    if (item === undefined && method === "POST") {
      if (headers["content-type"] !== "application/octet-stream") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bytes." });
      }
      const name = url.searchParams.get("name") ?? "";
      if (customEmojiNameProblem(name) !== undefined) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Name." });
      }
      const body = init?.body;
      const bytes = body instanceof Uint8Array ? body : new Uint8Array();
      const checked = customEmojiImageOf(bytes);
      if ("problem" in checked) {
        return json(400, {
          _tag: "CustomEmojiImageRefused",
          message: "No.",
          reason: checked.problem,
        });
      }
      if (role === "guest") return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      if (list.some((one) => one.name === name || one.aliases.includes(name))) {
        return json(409, { _tag: "CustomEmojiNameTaken", message: "Taken." });
      }
      if (list.length >= maxCustomEmoji) {
        return json(409, { _tag: "CustomEmojiLimitReached", message: "Full." });
      }
      const id = routes.add(workspaceId, {
        name,
        aliases: [],
        animated: checked.animated,
        source: "zeke",
        addedByUserId: user.id,
        bytes,
      });
      const added = (emoji.get(workspaceId) ?? []).find((one) => one.id === id);
      return json(200, {
        _tag: "CustomEmojiAdded",
        emoji: added === undefined ? null : emojiView(workspaceId, added, user.id),
      });
    }
    if (item === "import" && part === undefined) {
      if (method === "POST") {
        if (headers["content-type"] !== "application/json") {
          return json(400, { _tag: "InvalidWorkspaceRequest", message: "JSON." });
        }
        if (!runsWorkspace(role)) {
          return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
        }
        const refusal = routes.importRefusal;
        if (refusal !== undefined) {
          return json(refusal.status, { _tag: refusal.tag, message: "No.", ...refusal.fields });
        }
        routes.runs.set(workspaceId, {
          state: "running",
          total: 3,
          added: 0,
          settled: 0,
          skipped: { clash: 0, name: 0, tooLarge: 0, unsupported: 0, limit: 0, failed: 0 },
          leftOut: [],
          startedAt: addedAt,
          finishedAt: null,
        });
      }
      return json(200, importView(workspaceId, role));
    }
    const found = list.find((one) => one.id === item);
    if (part === "image" && method === "GET") {
      routes.imageReads.push(item ?? "");
      if (found === undefined) return json(404, { _tag: "CustomEmojiNotFound", message: "No." });
      return new Response(new Blob([found.bytes.slice()]), {
        status: 200,
        headers: {
          "content-type": found.animated ? "image/gif" : "image/png",
          "content-length": String(found.bytes.length),
        },
      });
    }
    if (part === undefined && method === "DELETE") {
      if (headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "JSON." });
      }
      if (found === undefined) return json(404, { _tag: "CustomEmojiNotFound", message: "No." });
      const mayRemove =
        runsWorkspace(role) || (found.addedByUserId === user.id && role !== "guest");
      if (!mayRemove) return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      emoji.set(
        workspaceId,
        list.filter((one) => one.id !== found.id),
      );
      return json(200, { _tag: "CustomEmojiRemoved", emojiId: found.id });
    }
    return new Response("Not found", { status: 404 });
  };
  return routes;
};

export type CustomEmojiRoutes = ReturnType<typeof installCustomEmojiRoutes>;

/** A stand-in for the window: remembers every view it was sent. */
export const makeCustomEmojiListener = () => {
  const views: Array<CustomEmojiView> = [];
  const layer = Layer.succeed(
    CustomEmojiListener,
    CustomEmojiListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** `CustomEmoji` on top of `Workspaces` and `Accounts`, as the app builds them. */
export const customEmojiLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  views: ReturnType<typeof makeCustomEmojiListener>,
  options: { accounts?: AccountsOptions } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return CustomEmoji.layer.pipe(
    Layer.provide([server, views.layer]),
    Layer.provideMerge(workspacesLayer(world, workspacesWorld, options.accounts)),
  );
};

/** Waits until the custom emoji view satisfies `done`, letting background work run. */
export const waitForCustomEmoji = (done: (view: CustomEmojiView) => boolean) =>
  Effect.gen(function* () {
    const customEmoji = yield* CustomEmoji;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* customEmoji.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The custom emoji view never reached the expected state: ${JSON.stringify(yield* customEmoji.view)}`,
      ),
    );
  });
