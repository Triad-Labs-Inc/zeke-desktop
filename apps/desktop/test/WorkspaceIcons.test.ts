import { assert, describe, it } from "@effect/vitest";
import { workspaceIconSentences } from "@zeke/shared/workspaceIcons";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { WorkspaceIconPictures } from "../src/main/workspaceIcons/WorkspaceIconPictures.ts";
import { notices, Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { makeWorkspacesIpcHandlers } from "../src/main/workspaces/workspacesIpc.ts";
import {
  ada,
  makeWorld,
  scheme,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { gifOf, pngOf } from "./emojiImages.ts";
import {
  makeWorkspacesWorld,
  serverAddressOf,
  waitForWorkspaces,
  workspacesLayer,
} from "./workspacesFakes.ts";

/** Ada signed in, with `role` in the Analytical Engine. */
const adaWorld = (role: "owner" | "admin" | "member" = "owner") => {
  const world = makeWorld();
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [[ada, role]]);
  return { world, token, engine };
};

const layer = (world: TestWorld) =>
  WorkspaceIconPictures.layer.pipe(
    Layer.provide(
      ServerApi.layer({ serverAddress: serverAddressOf(), scheme, fetch: world.server.fetch }),
    ),
    Layer.provideMerge(workspacesLayer(world, makeWorkspacesWorld())),
  );

const run = <A, E>(
  world: TestWorld,
  use: Effect.Effect<A, E, Workspaces | WorkspaceIconPictures>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    return yield* use;
  }).pipe(Effect.provide(layer(world)));

const iconVersionOf = (workspaces: Workspaces["Service"], workspaceId: string) =>
  Effect.map(
    workspaces.view,
    (view) =>
      view.accounts
        .flatMap((account) => account.workspaces)
        .find((workspace) => workspace.id === workspaceId)?.iconVersion,
  );

/** A pasted picture, as the preload hands it. */
const pasted = (bytes: Uint8Array) => ({ name: "logo.png", size: bytes.length, bytes });

const iconRequests = (world: TestWorld, engine: string, method: string) =>
  world.server.requests.filter(
    (request) => request.method === method && request.path === `/api/workspaces/${engine}/icon`,
  );

describe("Changing a workspace's picture", () => {
  it.effect("puts an owner's picture as raw bytes, and the answer's version into the list", () =>
    Effect.gen(function* () {
      const { world, token, engine } = adaWorld();
      const picture = pngOf(64, 64);
      yield* run(
        world,
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          assert.isUndefined(yield* iconVersionOf(workspaces, engine));
          yield* workspaces.setIcon(ada.id, engine, pasted(picture));
          assert.strictEqual(yield* iconVersionOf(workspaces, engine), 1);
          assert.isNull((yield* workspaces.view).notice);

          yield* workspaces.removeIcon(ada.id, engine);
          assert.isUndefined(yield* iconVersionOf(workspaces, engine));
          assert.isNull((yield* workspaces.view).notice);
        }),
      );
      const [put] = iconRequests(world, engine, "PUT");
      assert.strictEqual(put?.headers["content-type"], "application/octet-stream");
      assert.strictEqual(put?.headers["authorization"], `Bearer ${token}`);
      const [removal] = iconRequests(world, engine, "DELETE");
      assert.strictEqual(removal?.headers["content-type"], "application/json");
    }),
  );

  it.effect("says only owners and admins may, when a member tries", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld("member");
      yield* run(
        world,
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          yield* workspaces.setIcon(ada.id, engine, pasted(pngOf(64, 64)));
          assert.strictEqual((yield* workspaces.view).notice, notices.iconNotAllowed);
          assert.isUndefined(yield* iconVersionOf(workspaces, engine));
        }),
      );
    }),
  );

  it.effect("says why the server refused the bytes, by the reason its answer gives", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(
        world,
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          for (const reason of ["too-large", "too-many-pixels", "not-an-image"] as const) {
            world.server.nextIconAnswer = {
              status: 400,
              body: { _tag: "WorkspaceIconRefused", message: "No.", reason },
            };
            yield* workspaces.setIcon(ada.id, engine, pasted(pngOf(64, 64)));
            assert.strictEqual((yield* workspaces.view).notice, workspaceIconSentences[reason]);
          }
          assert.isUndefined(yield* iconVersionOf(workspaces, engine));
        }),
      );
    }),
  );

  it.effect("never says a malformed request is about the workspace's name", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* run(
        world,
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          for (const change of [
            workspaces.setIcon(ada.id, engine, pasted(pngOf(64, 64))),
            workspaces.removeIcon(ada.id, engine),
          ]) {
            world.server.nextIconAnswer = {
              status: 400,
              body: { _tag: "InvalidWorkspaceRequest", message: "No." },
            };
            yield* change;
            assert.strictEqual((yield* workspaces.view).notice, notices.unreachable);
          }
        }),
      );
    }),
  );
});

/** Runs `use` with the workspace IPC handlers once the lists loaded. */
const withHandlers = <A, E>(
  world: TestWorld,
  use: (handlers: Effect.Success<typeof makeWorkspacesIpcHandlers>) => Effect.Effect<A, E>,
) =>
  run(
    world,
    Effect.flatMap(makeWorkspacesIpcHandlers, (handlers) => use(handlers)),
  );

describe("The window's picture requests", () => {
  it.effect("sends a pasted picture, checked first, and answers the view with its version", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld("admin");
      const picture = pngOf(64, 64);
      const view = yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.setWorkspaceIcon]({
          accountId: ada.id,
          workspaceId: engine,
          image: { name: "logo.png", size: picture.length, bytes: picture },
        }),
      );
      assert.strictEqual(view.accounts[0]?.workspaces[0]?.iconVersion, 1);
      assert.lengthOf(iconRequests(world, engine, "PUT"), 1);
    }),
  );

  it.effect("refuses a file that is not a PNG, JPEG or WebP without asking the server", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const gif = gifOf(16, 16);
      const view = yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.setWorkspaceIcon]({
          accountId: ada.id,
          workspaceId: engine,
          image: { name: "logo.gif", size: gif.length, bytes: gif },
        }),
      );
      assert.strictEqual(view.notice, workspaceIconSentences["not-an-image"]);
      assert.lengthOf(iconRequests(world, engine, "PUT"), 0);
    }),
  );

  it.effect("changes nothing for a request of the wrong shape", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      yield* withHandlers(world, (handlers) =>
        handlers[IpcChannel.setWorkspaceIcon]({ accountId: ada.id, workspaceId: engine }),
      );
      assert.lengthOf(iconRequests(world, engine, "PUT"), 0);
    }),
  );
});

describe("Serving a workspace's picture to the window", () => {
  it.effect("serves the listed version from the server once, and nothing else", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const picture = pngOf(64, 64);
      yield* run(
        world,
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          const pictures = yield* WorkspaceIconPictures;
          yield* workspaces.setIcon(ada.id, engine, pasted(picture));
          const listed = { accountId: ada.id, workspaceId: engine, version: 1 };
          const first = yield* pictures.serve(listed);
          assert.strictEqual(first.status, "ok");
          if (first.status === "ok") {
            assert.strictEqual(first.kind, "png");
            assert.deepStrictEqual(first.bytes, picture);
          }
          // Kept in memory: a second ask reads nothing.
          assert.strictEqual((yield* pictures.serve(listed)).status, "ok");
          assert.lengthOf(iconRequests(world, engine, "GET"), 1);

          // A version the list does not name asks nothing.
          assert.strictEqual(
            (yield* pictures.serve({ ...listed, version: 7 })).status,
            "not-found",
          );
          assert.lengthOf(iconRequests(world, engine, "GET"), 1);

          // Removed: the list names no picture, so none is served.
          yield* workspaces.removeIcon(ada.id, engine);
          assert.strictEqual((yield* pictures.serve(listed)).status, "not-found");
        }),
      );
    }),
  );

  it.effect(
    "forgets a picture once no list names it: replaced, removed, or its workspace left",
    () =>
      Effect.gen(function* () {
        const { world, engine } = adaWorld();
        const picture = pngOf(64, 64);
        const [fakeEngine] = world.server.workspaces;
        yield* run(
          world,
          Effect.gen(function* () {
            const workspaces = yield* Workspaces;
            const pictures = yield* WorkspaceIconPictures;
            const listed = { accountId: ada.id, workspaceId: engine, version: 1 };
            /** The server names version 1 again, and the app loads the list. */
            const nameVersionOneAgain = Effect.gen(function* () {
              if (fakeEngine !== undefined) {
                fakeEngine.roles.set(ada.id, "owner");
                fakeEngine.icon = { version: 1, kind: "png", bytes: picture };
              }
              yield* workspaces.reload(ada.id);
              assert.strictEqual(yield* iconVersionOf(workspaces, engine), 1);
            });
            const changes: ReadonlyArray<Effect.Effect<void>> = [
              workspaces.setIcon(ada.id, engine, pasted(pngOf(32, 32))),
              workspaces.removeIcon(ada.id, engine),
              Effect.gen(function* () {
                fakeEngine?.roles.delete(ada.id);
                yield* workspaces.reload(ada.id);
                assert.isUndefined(yield* iconVersionOf(workspaces, engine));
              }),
            ];
            yield* workspaces.setIcon(ada.id, engine, pasted(picture));
            assert.strictEqual((yield* pictures.serve(listed)).status, "ok");
            let reads = 1;
            assert.lengthOf(iconRequests(world, engine, "GET"), reads);
            for (const change of changes) {
              yield* change;
              yield* nameVersionOneAgain;
              // Memory let the old picture go: the same version is read again.
              assert.strictEqual((yield* pictures.serve(listed)).status, "ok");
              reads += 1;
              assert.lengthOf(iconRequests(world, engine, "GET"), reads);
            }
          }),
        );
      }),
  );
});
