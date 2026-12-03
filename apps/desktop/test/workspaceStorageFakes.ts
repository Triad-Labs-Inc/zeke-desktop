import type { WorkspaceStorageView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { ServerApi } from "../src/main/ServerApi.ts";
import {
  WorkspaceStorage,
  WorkspaceStorageListener,
} from "../src/main/workspaceStorage/WorkspaceStorage.ts";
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
 * The storage route on the fake server (`accountsFakes.ts`), with the
 * real server's rules (`readStorage` in `workspaceRoutes.ts`): sign-in,
 * then membership (404), then the role (403 for anyone but owners and
 * admins). Also a stand-in for the window's listener.
 */
export const installWorkspaceStorageRoutes = (server: FakeServer) => {
  const routes = {
    /** What each workspace's storage holds, in bytes; none is 0. */
    used: new Map<string, number>(),
    limitBytes: 100_000_000_000,
    members: 2,
  };
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match = /^\/api\/workspaces\/([^/]+)\/storage$/.exec(url.pathname);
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
    const workspaceId = match[1] ?? "";
    const workspace = server.workspaces.find((candidate) => candidate.id === workspaceId);
    const role = workspace?.roles.get(user.id);
    if (workspace === undefined || role === undefined) {
      return json(404, { _tag: "WorkspaceNotFound", message: "No." });
    }
    if (role !== "owner" && role !== "admin") {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Not allowed." });
    }
    return json(200, {
      _tag: "WorkspaceStorage",
      usedBytes: routes.used.get(workspaceId) ?? 0,
      limitBytes: routes.limitBytes,
      members: routes.members,
    });
  };
  return routes;
};

export type WorkspaceStorageRoutes = ReturnType<typeof installWorkspaceStorageRoutes>;

export const makeWorkspaceStorageListener = () => {
  const views: Array<WorkspaceStorageView> = [];
  const layer = Layer.succeed(
    WorkspaceStorageListener,
    WorkspaceStorageListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** `WorkspaceStorage` on top of `Workspaces` and `Accounts`, as the app builds them. */
export const workspaceStorageLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  views: ReturnType<typeof makeWorkspaceStorageListener>,
  options: { accounts?: AccountsOptions } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return WorkspaceStorage.layer.pipe(
    Layer.provide([server, views.layer, world.browser.layer]),
    Layer.provideMerge(workspacesLayer(world, workspacesWorld, options.accounts)),
  );
};

/** Waits until the storage view satisfies `done`, letting background work run. */
export const waitForWorkspaceStorage = (done: (view: WorkspaceStorageView) => boolean) =>
  Effect.gen(function* () {
    const storage = yield* WorkspaceStorage;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* storage.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The storage view never reached the expected state: ${JSON.stringify(yield* storage.view)}`,
      ),
    );
  });
