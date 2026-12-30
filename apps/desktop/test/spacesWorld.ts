import type { DocsView, SpacesView } from "@zeke/shared";
import { Effect, Layer, Random } from "effect";
import { Cache } from "../src/main/cache/Cache.ts";
import { Docs, DocsListener } from "../src/main/docs/Docs.ts";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { DocSync, DocSyncListener } from "../src/main/docs/DocSync.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Spaces, SpacesListener } from "../src/main/spaces/Spaces.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  scheme,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld } from "./channelsFakes.ts";
import { installDocRoutes, makeFakeDocRoom } from "./docsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld } from "./messagesFakes.ts";
import { type FakeSpace, installSpaceRoutes } from "./spacesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * The main process's Spaces and docs over the fake server and a real
 * cache file, for `Spaces.test.ts` and `SpacesManage.test.ts`: Ada signed
 * in, her workspace and Space, and `run`, which waits for the Spaces list
 * before `use`.
 */

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

export interface Setup {
  readonly world: TestWorld;
  readonly liveWorld: LiveWorld;
  readonly spaceRoutes: ReturnType<typeof installSpaceRoutes>;
  readonly docRoutes: ReturnType<typeof installDocRoutes>;
  readonly docRoom: ReturnType<typeof makeFakeDocRoom>;
  readonly engine: string;
  readonly research: FakeSpace;
}

/** Ada, signed in, in the Analytical Engine with Grace; Ada's Space "Research" there. */
export const adaWorld = (cacheFolder = makeCacheFolder()): Setup => {
  const world = makeWorld({ cache: Cache.layer({ folder: cacheFolder }) });
  installMemberRoutes(world.server);
  const channelRoutes = installChannelRoutes(world.server);
  installMessageRoutes(world.server, channelRoutes);
  const liveWorld = makeLiveWorld(world);
  const docRoutes = installDocRoutes(world.server);
  const docRoom = makeFakeDocRoom(world.server, docRoutes);
  const spaceRoutes = installSpaceRoutes(world.server, docRoutes);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const research = spaceRoutes.addSpace(engine, ada, "Research");
  return { world, liveWorld, spaceRoutes, docRoutes, docRoom, engine, research };
};

export const run = <A, E>(
  setup: Setup,
  use: (
    views: Array<SpacesView>,
  ) => Effect.Effect<A, E, Spaces | Docs | DocSync | Cache | Workspaces | Accounts>,
  done: (view: SpacesView) => boolean = (view) =>
    view.workspace?.status === "loaded" && !view.workspace.fromCache,
) => {
  const views: Array<SpacesView> = [];
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: setup.world.server.fetch,
  });
  const docRoom = setup.docRoom;
  const docSync = DocSync.layer({ serverAddress: serverAddressOf() }).pipe(
    Layer.provide([
      server,
      docRoom.layer,
      Layer.succeed(DocSyncListener, DocSyncListener.of({ event: () => Effect.void })),
      DocMediaPictures.layer.pipe(Layer.provide(server)),
    ]),
  );
  const docs = Docs.layer.pipe(
    Layer.provide([
      server,
      Layer.succeed(
        DocsListener,
        DocsListener.of({
          changed: () => Effect.void,
          commentsChanged: () => Effect.void,
          agentRunsChanged: () => Effect.void,
        }),
      ),
    ]),
    Layer.provideMerge(docSync),
  );
  const spaces = Spaces.layer.pipe(
    Layer.provide([
      server,
      Layer.succeed(
        SpacesListener,
        SpacesListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
      ),
    ]),
    Layer.merge(docs),
  );
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForSpaces(done);
    return yield* use(views);
  }).pipe(
    Effect.provide(
      spaces.pipe(
        Layer.provideMerge(
          liveLayer(
            setup.world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            makeChannelsWorld(),
            makeMessagesWorld(),
            setup.liveWorld,
          ),
        ),
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
  );
};

export const waitForSpaces = (done: (view: SpacesView) => boolean) =>
  Effect.gen(function* () {
    const spaces = yield* Spaces;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* spaces.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The Spaces view never got there"));
  });

export const waitForDocs = (done: (view: DocsView) => boolean) =>
  Effect.gen(function* () {
    const docs = yield* Docs;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* docs.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The docs view never got there"));
  });

export const names = (view: SpacesView) => view.workspace?.spaces.map((space) => space.name) ?? [];
export const homeOf = (view: SpacesView, spaceId: string) =>
  view.workspace?.homes.find((home) => home.spaceId === spaceId);

/**
 * The next `GET path` answers what the server had when it came, but only
 * once `release` is called; later requests answer at once.
 */
export const answerLate = (setup: Setup, path: string, method = "GET") => {
  const late = Promise.withResolvers<void>();
  const answering = setup.world.server.answer;
  let holding = true;
  let asked = false;
  setup.world.server.answer = async (input, init) => {
    const reading =
      holding &&
      (init?.method ?? "GET") === method &&
      new URL(String(input instanceof Request ? input.url : input)).pathname === path;
    if (reading) {
      holding = false;
      asked = true;
    }
    const answer = await answering(input, init);
    if (reading) {
      await late.promise;
    }
    return answer;
  };
  return { release: () => late.resolve(), asked: () => asked };
};
