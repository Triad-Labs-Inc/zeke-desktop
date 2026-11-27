import type { WorkspacesView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { ServerApi } from "../src/main/ServerApi.ts";
import { SelectionFile, SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";
import { Workspaces, WorkspacesListener } from "../src/main/workspaces/Workspaces.ts";
import { accountsLayer, scheme, serverAddress, settle, type TestWorld } from "./accountsFakes.ts";

/**
 * Stand-ins for the workspaces' disk and window, over the accounts' test
 * world (`accountsFakes.ts`), whose fake server also answers the workspace
 * routes.
 */

/** An in-memory selection file. */
export const makeSelectionFile = (contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0 };
  const layer = Layer.succeed(
    SelectionFile,
    SelectionFile.of({
      read: Effect.suspend(() =>
        file.failRead
          ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
          : Effect.succeed(file.contents),
      ),
      write: (text) =>
        Effect.suspend(() => {
          if (file.failWrite) {
            return Effect.fail(new SelectionFileFailed({ operation: "write" }));
          }
          file.contents = text;
          file.writes += 1;
          return Effect.void;
        }),
    }),
  );
  return Object.assign(file, { layer });
};

export type MemorySelectionFile = ReturnType<typeof makeSelectionFile>;

/** Collects every workspaces view the window would have been sent. */
export const makeWorkspacesListener = () => {
  const views: Array<WorkspacesView> = [];
  const layer = Layer.succeed(
    WorkspacesListener,
    WorkspacesListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

export interface WorkspacesWorld {
  readonly selection: MemorySelectionFile;
  readonly windowViews: ReturnType<typeof makeWorkspacesListener>;
}

export const makeWorkspacesWorld = (
  options: { selection?: MemorySelectionFile } = {},
): WorkspacesWorld => ({
  selection: options.selection ?? makeSelectionFile(),
  windowViews: makeWorkspacesListener(),
});

/** The options `accountsLayer` takes: which server the run has, if any. */
export type AccountsOptions = Parameters<typeof accountsLayer>[1];

/** The server address `accountsLayer` uses for `options`. */
export const serverAddressOf = (options: AccountsOptions = {}) =>
  "serverAddress" in options ? options.serverAddress : serverAddress;

/** `Workspaces` on top of `Accounts`, as the app builds them; both services are provided. */
export const workspacesLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  accountsOptions: AccountsOptions = {},
) =>
  Workspaces.layer.pipe(
    Layer.provide([
      ServerApi.layer({
        serverAddress: serverAddressOf(accountsOptions),
        scheme,
        fetch: world.server.fetch,
      }),
      workspacesWorld.selection.layer,
      workspacesWorld.windowViews.layer,
    ]),
    Layer.provideMerge(accountsLayer(world, accountsOptions)),
  );

/** Waits until the workspaces view satisfies `done`, letting background work run. */
export const waitForWorkspaces = (done: (view: WorkspacesView) => boolean) =>
  Effect.gen(function* () {
    const workspaces = yield* Workspaces;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* workspaces.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The workspaces view never reached the expected state"));
  });
