import type { JoinView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { Join, JoinListener } from "../src/main/invites/Join.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { scheme, settle, type TestWorld } from "./accountsFakes.ts";
import {
  type AccountsOptions,
  serverAddressOf,
  workspacesLayer,
  type WorkspacesWorld,
} from "./workspacesFakes.ts";

/**
 * A stand-in for joining's window. The fake server's invite routes are in
 * `membersFakes.ts` (`installMemberRoutes`).
 */

/** Collects every join view the window would have been sent. */
export const makeJoinListener = () => {
  const views: Array<JoinView> = [];
  const layer = Layer.succeed(
    JoinListener,
    JoinListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/**
 * `Join` on top of `Workspaces` and `Accounts`, as the app builds them; all
 * three services are provided. `accounts` says which server the run has, as
 * for `accountsLayer`.
 */
export const joinLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  options: { accounts?: AccountsOptions } = {},
) =>
  Join.layer.pipe(
    Layer.provide([
      ServerApi.layer({
        serverAddress: serverAddressOf(options.accounts),
        scheme,
        fetch: world.server.fetch,
      }),
      makeJoinListener().layer,
    ]),
    Layer.provideMerge(workspacesLayer(world, workspacesWorld, options.accounts)),
  );

/** Waits until the join view satisfies `done`, letting background work run. */
export const waitForJoin = (done: (view: JoinView) => boolean) =>
  Effect.gen(function* () {
    const join = yield* Join;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* join.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The join view never reached the expected state"));
  });
