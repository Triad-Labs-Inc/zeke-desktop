import { assert, describe, it } from "@effect/vitest";
import { spaceDocsPath, spacePath, workspaceSpacesPath } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { docNotices } from "../src/main/docs/docNotices.ts";
import { Docs } from "../src/main/docs/Docs.ts";
import { makeDocsIpcHandlers, notValidSentence } from "../src/main/docs/docsIpc.ts";
import { Spaces, spaceNotices } from "../src/main/spaces/Spaces.ts";
import { makeSpacesIpcHandlers } from "../src/main/spaces/spacesIpc.ts";
import { ada, grace, holdRequests, settle } from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import {
  adaWorld,
  answerLate,
  homeOf,
  names,
  run,
  type Setup,
  waitForDocs,
  waitForSpaces,
} from "./spacesWorld.ts";

/**
 * The Spaces list, the homes opened and creating Spaces in the main
 * process (`Spaces.ts`), and their IPC answers (`spacesIpc.ts`), over the
 * fake server and a real cache file: the list and a home from the cache
 * first, then the server, and readable offline; read again on
 * `SpacesChanged`; a gone home back once its Space is listed again; a new
 * Space with its first members in one request, all or nothing, and never
 * dropped by a list read that started before it; a doc made in a Space
 * joining the docs list (`Docs.createSpaceDoc`); and the window's input
 * checked before anything is asked.
 */

afterEach(removeCacheFolders);

const listReads = (setup: Setup) =>
  setup.world.server.requests.filter(
    (request) => request.method === "GET" && request.path === workspaceSpacesPath(setup.engine),
  ).length;

describe("Spaces", () => {
  it.effect("lists the person's Spaces, then shows them from the cache, offline too", () =>
    Effect.gen(function* () {
      const cacheFolder = makeCacheFolder();
      const setup = adaWorld(cacheFolder);
      // Grace's Space, which Ada is not in, is never listed.
      setup.spaceRoutes.addSpace(setup.engine, grace, "Grace's own");
      const first = yield* run(setup, () => Effect.flatMap(Spaces, (spaces) => spaces.view));
      assert.deepStrictEqual(names(first), ["Research"]);
      assert.strictEqual(first.workspace?.spaces[0]?.role, "edit");

      // The next start: the cached list shows while the server's is out.
      setup.spaceRoutes.addSpace(setup.engine, ada, "Board");
      const held = holdRequests(setup.world, workspaceSpacesPath(setup.engine));
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            const cached = yield* Effect.flatMap(Spaces, (spaces) => spaces.view);
            assert.deepStrictEqual(names(cached), ["Research"]);
            assert.isTrue(cached.workspace?.fromCache);
            held.release();
            const loaded = yield* waitForSpaces((view) => view.workspace?.fromCache === false);
            assert.deepStrictEqual(names(loaded), ["Board", "Research"]);
          }),
        (view) => view.workspace?.fromCache === true,
      );

      // A start with the server down: the cached list still reads.
      setup.world.server.mode = "down";
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            const offline = yield* Effect.flatMap(Spaces, (spaces) => spaces.view);
            assert.deepStrictEqual(names(offline), ["Board", "Research"]);
            assert.strictEqual(offline.workspace?.status, "loaded");
            assert.isTrue(offline.workspace?.fromCache);
          }),
        (view) => view.workspace?.status === "loaded",
      );
    }),
  );

  it.effect("opens a Space's home from the server, then from the cache offline", () =>
    Effect.gen(function* () {
      const cacheFolder = makeCacheFolder();
      const setup = adaWorld(cacheFolder);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          const home = homeOf(yield* spaces.view, setup.research.id);
          assert.strictEqual(home?.status, "loaded");
          assert.strictEqual(home?.details?.name, "Research");
          // Its documents are the docs list's: the home never asks for them.
          assert.isFalse(
            setup.world.server.requests.some(
              (request) => request.path === spaceDocsPath(setup.engine, setup.research.id),
            ),
          );
        }),
      );
      setup.world.server.mode = "down";
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            const spaces = yield* Spaces;
            yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
            const home = homeOf(yield* spaces.view, setup.research.id);
            assert.isTrue(home?.fromCache);
            assert.strictEqual(home?.details?.name, "Research");
            assert.strictEqual(home?.status, "loaded");
          }),
        (view) => view.workspace?.status === "loaded",
      );
    }),
  );

  it.effect("says a Space the person left is gone, and forgets its cached home", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          setup.research.members.delete(ada.id);
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          const home = homeOf(yield* spaces.view, setup.research.id);
          assert.isTrue(home?.gone);
          assert.strictEqual(home?.error, spaceNotices.spaceGone);
          const cache = yield* Cache;
          assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, setup.research.id));

          // Added back: the next list has it again, and its home reads again.
          setup.research.members.set(ada.id, "comment");
          yield* spaces.refresh(ada.id, setup.engine);
          const back = homeOf(
            yield* waitForSpaces((view) => homeOf(view, setup.research.id)?.status === "loaded"),
            setup.research.id,
          );
          assert.isFalse(back?.gone);
          assert.isNull(back?.error);
          assert.strictEqual(back?.details?.role, "comment");
        }),
      );
    }),
  );

  it.effect("never brings back a Space a newer list dropped when an older home read answers", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          const late = answerLate(setup, spacePath(setup.engine, setup.research.id));
          const opening = yield* Effect.forkChild(
            spaces.openHome(ada.id, setup.engine, setup.research.id),
          );
          yield* waitForSpaces(() => late.asked());
          // Ada leaves Research while that read is out; a newer list no longer has it.
          setup.research.members.delete(ada.id);
          yield* spaces.refresh(ada.id, setup.engine);
          const dropped = yield* waitForSpaces(
            (view) => homeOf(view, setup.research.id)?.gone === true,
          );
          assert.deepStrictEqual(names(dropped), []);
          late.release();
          yield* Fiber.join(opening);
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), []);
          assert.isTrue(homeOf(view, setup.research.id)?.gone);
          assert.deepStrictEqual((yield* cache.spaceList(ada.id, setup.engine))?.spaces, []);
          assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, setup.research.id));
        }),
      );
    }),
  );

  it.effect("shows a first-opened home gone when a newer list drops it before it answers", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          const late = answerLate(setup, spacePath(setup.engine, setup.research.id));
          const opening = yield* Effect.forkChild(
            spaces.openHome(ada.id, setup.engine, setup.research.id),
          );
          yield* waitForSpaces(() => late.asked());
          assert.strictEqual(homeOf(yield* spaces.view, setup.research.id)?.status, "loading");
          setup.research.members.delete(ada.id);
          yield* spaces.refresh(ada.id, setup.engine);
          const dropped = yield* waitForSpaces(
            (view) => homeOf(view, setup.research.id)?.gone === true,
          );
          assert.isFalse(homeOf(dropped, setup.research.id)?.reloading);
          // The list alone says it is gone: the home is not read again.
          assert.strictEqual(
            setup.world.server.requests.filter(
              (request) =>
                request.method === "GET" &&
                request.path === spacePath(setup.engine, setup.research.id),
            ).length,
            1,
          );
          late.release();
          yield* Fiber.join(opening);
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), []);
          assert.isTrue(homeOf(view, setup.research.id)?.gone);
          assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, setup.research.id));
        }),
      );
    }),
  );

  it.effect("keeps a newer home read's details when an older one answers after it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          setup.research.name = "Old Name";
          const late = answerLate(setup, spacePath(setup.engine, setup.research.id));
          const older = yield* Effect.forkChild(
            spaces.openHome(ada.id, setup.engine, setup.research.id),
          );
          yield* waitForSpaces(() => late.asked());
          setup.research.name = "New Name";
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          assert.strictEqual(
            homeOf(yield* spaces.view, setup.research.id)?.details?.name,
            "New Name",
          );
          late.release();
          yield* Fiber.join(older);
          const view = yield* spaces.view;
          assert.strictEqual(homeOf(view, setup.research.id)?.details?.name, "New Name");
          assert.deepStrictEqual(names(view), ["New Name"]);
          assert.strictEqual(
            (yield* cache.spaceHome(ada.id, setup.engine, setup.research.id))?.name,
            "New Name",
          );
          assert.deepStrictEqual(
            (yield* cache.spaceList(ada.id, setup.engine))?.spaces.map((space) => space.name),
            ["New Name"],
          );
        }),
      );
    }),
  );

  it.effect(
    "creates a Space, alone or with first members in the same request, all or nothing",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        setup.spaceRoutes.refuseMembers.add("u-gone");
        yield* run(setup, () =>
          Effect.gen(function* () {
            const spaces = yield* Spaces;
            const alone = yield* spaces.createSpace(ada.id, setup.engine, {
              name: "  Design  ",
              description: "  ",
              memberIds: [],
              role: "edit",
            });
            assert.strictEqual(alone.status, "done");
            if (alone.status !== "done") return;
            assert.strictEqual(alone.value.name, "Design");
            assert.isNull(alone.value.description);

            const posts = () =>
              setup.world.server.requests.filter(
                (request) =>
                  request.method === "POST" &&
                  request.path.startsWith(workspaceSpacesPath(setup.engine)),
              );
            const before = posts().length;
            const together = yield* spaces.createSpace(ada.id, setup.engine, {
              name: "Board",
              description: "Decks for the board",
              memberIds: [grace.id],
              role: "comment",
            });
            assert.strictEqual(together.status, "done");
            if (together.status !== "done") return;
            assert.deepStrictEqual(
              together.value.members.map((member) => [member.userId, member.role]),
              [
                [ada.id, "edit"],
                [grace.id, "comment"],
              ],
            );
            // One request, with its first members in it.
            assert.strictEqual(posts().length, before + 1);
            assert.deepStrictEqual(JSON.parse(posts().at(-1)?.body ?? "{}"), {
              name: "Board",
              description: "Decks for the board",
              members: { userIds: [grace.id], role: "comment" },
            });
            const view = yield* spaces.view;
            assert.deepStrictEqual(names(view), ["Board", "Design", "Research"]);
            // It opens at once, from what is held.
            assert.strictEqual(homeOf(view, together.value.id)?.status, "loaded");
            const cache = yield* Cache;
            assert.strictEqual(
              (yield* cache.spaceHome(ada.id, setup.engine, together.value.id))?.name,
              "Board",
            );

            // Someone who may not be added refuses it all: nothing is made.
            const refused = yield* spaces.createSpace(ada.id, setup.engine, {
              name: "Refused",
              description: null,
              memberIds: [grace.id, "u-gone"],
              role: "view",
            });
            // Our own sentence for it shows, never the server's text.
            assert.deepStrictEqual(refused, {
              status: "error",
              message: "This person cannot be added to this Space.",
            });
            assert.deepStrictEqual(names(yield* spaces.view), ["Board", "Design", "Research"]);
          }),
        );
      }),
  );

  it.effect("keeps a Space just created when a list read that started before it answers", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          // The next list read answers what the server had when it came, late.
          const late = Promise.withResolvers<void>();
          const answering = setup.world.server.answer;
          let holding = true;
          setup.world.server.answer = async (input, init) => {
            const reading =
              holding &&
              (init?.method ?? "GET") === "GET" &&
              new URL(String(input instanceof Request ? input.url : input)).pathname ===
                workspaceSpacesPath(setup.engine);
            const answer = await answering(input, init);
            if (reading) {
              holding = false;
              await late.promise;
            }
            return answer;
          };
          const reading = yield* Effect.forkChild(spaces.refresh(ada.id, setup.engine));
          yield* waitForSpaces((view) => view.workspace?.reloading === true);
          const made = yield* spaces.createSpace(ada.id, setup.engine, {
            name: "Board",
            description: null,
            memberIds: [],
            role: "edit",
          });
          assert.strictEqual(made.status, "done");
          if (made.status !== "done") return;
          const reads = listReads(setup);
          late.resolve();
          yield* Fiber.join(reading);
          // The stale list (without Board) only ended the reload.
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), ["Board", "Research"]);
          assert.isFalse(view.workspace?.reloading);
          assert.isFalse(homeOf(view, made.value.id)?.gone);
          // And the list is read again for any other change it held.
          yield* TestClock.adjust("500 millis");
          yield* waitForSpaces(() => listReads(setup) > reads);
          const again = yield* waitForSpaces((latest) => latest.workspace?.reloading === false);
          assert.deepStrictEqual(names(again), ["Board", "Research"]);
          const cache = yield* Cache;
          assert.deepStrictEqual(
            (yield* cache.spaceList(ada.id, setup.engine))?.spaces.map((space) => space.name),
            ["Board", "Research"],
          );
        }),
      );
    }),
  );

  it.effect("refuses a Space with no name without asking, and passes on the server's refusal", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const before = setup.world.server.requests.length;
          const blank = yield* spaces.createSpace(ada.id, setup.engine, {
            name: "   ",
            description: null,
            memberIds: [],
            role: "edit",
          });
          assert.deepStrictEqual(blank, { status: "error", message: spaceNotices.badName });
          const long = yield* spaces.createSpace(ada.id, setup.engine, {
            name: "Fine",
            description: "x".repeat(501),
            memberIds: [],
            role: "edit",
          });
          assert.deepStrictEqual(long, { status: "error", message: spaceNotices.badDescription });
          assert.strictEqual(setup.world.server.requests.length, before);

          setup.world.server.mode = "down";
          const down = yield* spaces.createSpace(ada.id, setup.engine, {
            name: "Design",
            description: null,
            memberIds: [],
            role: "edit",
          });
          assert.deepStrictEqual(down, { status: "error", message: spaceNotices.unreachable });
        }),
      );
    }),
  );

  it.effect("makes a doc in a Space: it joins the docs list at once; a viewer is refused", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "view"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* waitForDocs((view) => view.workspace?.status === "loaded");
          const made = yield* docs.createSpaceDoc(ada.id, setup.engine, setup.research.id);
          assert.strictEqual(made.status, "done");
          if (made.status !== "done") return;
          assert.strictEqual(made.value.spaceId, setup.research.id);
          assert.strictEqual(made.value.kind, "doc");
          // The docs list holds it before any notice: a Space's home reads it there.
          const listed = (yield* docs.view).workspace?.docs.find((doc) => doc.id === made.value.id);
          assert.strictEqual(listed?.spaceId, setup.research.id);
          const posted = setup.world.server.requests.filter(
            (request) =>
              request.method === "POST" &&
              request.path === spaceDocsPath(setup.engine, setup.research.id),
          );
          assert.deepStrictEqual(JSON.parse(posted[0]?.body ?? "{}"), {
            title: "Untitled doc",
            kind: "doc",
          });

          const refused = yield* docs.createSpaceDoc(ada.id, setup.engine, board.id);
          assert.deepStrictEqual(refused, {
            status: "error",
            message: docNotices.spaceNotAllowed,
          });
        }),
      );
    }),
  );

  it.effect("reads the list and the homes open again a moment after SpacesChanged", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          yield* TestClock.adjust("1 second");
          yield* settle;
          const before = listReads(setup);
          setup.research.name = "Customer research";
          setup.spaceRoutes.addSpace(setup.engine, grace, "Design crit", [[ada, "comment"]]);
          for (const socket of setup.liveWorld.room.openSockets(setup.engine)) {
            socket.notify({ _tag: "SpacesChanged" });
          }
          yield* settle;
          assert.strictEqual(listReads(setup), before);
          yield* TestClock.adjust("500 millis");
          const view = yield* waitForSpaces(
            (latest) =>
              names(latest).includes("Design crit") &&
              homeOf(latest, setup.research.id)?.details?.name === "Customer research",
          );
          assert.deepStrictEqual(names(view), ["Customer research", "Design crit"]);
          assert.strictEqual(view.workspace?.spaces[1]?.role, "comment");
          assert.strictEqual(homeOf(view, setup.research.id)?.details?.name, "Customer research");
          assert.strictEqual(listReads(setup), before + 1);
        }),
      );
    }),
  );
});

describe("the Spaces IPC", () => {
  it.effect("checks the window's input before anything is asked", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSpacesIpcHandlers;
          const docHandlers = yield* makeDocsIpcHandlers;
          const before = setup.world.server.requests.length;
          assert.deepStrictEqual(yield* handlers[IpcChannel.createSpace]({ accountId: ada.id }), {
            status: "error",
            message: notValidSentence,
          });
          // A request missing what the window always sends is refused too.
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.createSpace]({
              accountId: ada.id,
              workspaceId: setup.engine,
              request: { name: "Design" },
            }),
            { status: "error", message: notValidSentence },
          );
          assert.deepStrictEqual(
            yield* docHandlers[IpcChannel.createSpaceDoc]({
              accountId: ada.id,
              workspaceId: setup.engine,
              spaceId: "not a uuid",
            }),
            { status: "error", message: notValidSentence },
          );
          assert.strictEqual(setup.world.server.requests.length, before);
          const created = yield* handlers[IpcChannel.createSpace]({
            accountId: ada.id,
            workspaceId: setup.engine,
            request: { name: "Design", description: null, memberIds: [grace.id], role: "view" },
          });
          assert.strictEqual(created.status, "done");
          const view = yield* handlers[IpcChannel.getSpaces](undefined);
          assert.deepStrictEqual(
            view.workspace?.spaces.map((space) => space.name),
            ["Design", "Research"],
          );
        }),
      );
    }),
  );
});
