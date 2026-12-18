import { Effect, Layer, Random } from "effect";
import type { DocSessionEvent, DocSessionState } from "../src/docsIpc.ts";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { DocSync, DocSyncListener } from "../src/main/docs/DocSync.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  scheme,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder } from "./cacheFakes.ts";
import {
  type DocRoutes,
  type FakeDoc,
  type FakeDocRoom,
  installDocRoutes,
  makeFakeDocRoom,
} from "./docsFakes.ts";
import { waitUntil } from "./liveFakes.ts";
import {
  makeWorkspacesWorld,
  serverAddressOf,
  waitForWorkspaces,
  workspacesLayer,
} from "./workspacesFakes.ts";

/**
 * The open doc's sync in the main process (`DocSync.ts`) over the fake
 * server, the fake doc room and a real cache file: the world the
 * `DocSync*.test.ts` files share.
 */

export const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

export interface Setup {
  readonly world: TestWorld;
  readonly routes: DocRoutes;
  readonly room: FakeDocRoom;
  readonly engine: string;
  readonly notes: FakeDoc;
  readonly token: string;
}

/** Ada, signed in, owns the Analytical Engine with Grace, and her doc "Notes" there. */
export const adaWorld = (): Setup => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
  const routes = installDocRoutes(world.server);
  const room = makeFakeDocRoom(world.server, routes);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const notes = routes.addDoc(engine, ada, "Notes");
  return { world, routes, room, engine, notes, token };
};

/** Ada's own doc "Plan", shared with her by Grace with `role`. */
export const gracesDoc = (setup: Setup, role: "view" | "edit") => {
  const plan = setup.routes.addDoc(setup.engine, grace, "Plan");
  plan.access.set(ada.id, role);
  return plan;
};

export type Services = DocSync | DocMediaPictures | Workspaces | Accounts | Cache;

/**
 * Runs `use` once Ada is signed in and her workspaces are listed,
 * collecting every doc event. `yieldOnSnapshot`: the window takes a
 * moment over each snapshot, so other work runs in between. `onEvent`
 * runs as each event arrives, inside the step that sent it.
 */
export const run = <A, E>(
  setup: Setup,
  use: (events: Array<DocSessionEvent>) => Effect.Effect<A, E, Services>,
  options: {
    readonly yieldOnSnapshot?: boolean;
    readonly onEvent?: (event: DocSessionEvent) => Effect.Effect<void>;
  } = {},
) => {
  const events: Array<DocSessionEvent> = [];
  const listener = Layer.succeed(
    DocSyncListener,
    DocSyncListener.of({
      event: (event) =>
        Effect.sync(() => events.push(event)).pipe(
          Effect.andThen(options.onEvent?.(event) ?? Effect.void),
          Effect.andThen(
            options.yieldOnSnapshot === true && event.kind === "snapshot"
              ? Effect.yieldNow
              : Effect.void,
          ),
        ),
    }),
  );
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: setup.world.server.fetch,
  });
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status === "loaded"),
    );
    return yield* use(events);
  }).pipe(
    Effect.provide(
      DocSync.layer({ serverAddress: serverAddressOf() }).pipe(
        Layer.provide([server, setup.room.layer, listener]),
        Layer.provideMerge(DocMediaPictures.layer.pipe(Layer.provide(server))),
        Layer.provideMerge(workspacesLayer(setup.world, makeWorkspacesWorld())),
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
  );
};

/** The latest state the window heard. */
export const lastState = (events: ReadonlyArray<DocSessionEvent>): DocSessionState | undefined => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind === "state" || event?.kind === "snapshot") return event.state;
  }
  return undefined;
};

/** Waits until the latest state satisfies `done`. */
export const waitForState = (
  events: ReadonlyArray<DocSessionEvent>,
  what: string,
  done: (state: DocSessionState) => boolean,
) =>
  waitUntil(what, () => {
    const state = lastState(events);
    return state !== undefined && done(state);
  });

/** Opens `doc` as Ada; answers the session id. */
export const openAsAda = (setup: Setup, doc: FakeDoc) =>
  Effect.gen(function* () {
    const docSync = yield* DocSync;
    const answer = yield* docSync.openDoc(ada.id, setup.engine, doc.id);
    if (answer.status !== "opened") throw new Error(answer.message);
    return answer;
  });

export const cachedDoc = (setup: Setup, doc: FakeDoc) =>
  Effect.gen(function* () {
    return yield* (yield* Cache).cachedDoc(ada.id, setup.engine, doc.id);
  });
