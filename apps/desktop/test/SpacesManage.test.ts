import { assert, describe, it } from "@effect/vitest";
import {
  docSpacePlacePath,
  spaceMemberPath,
  spaceMembersPath,
  spacePath,
  workspaceSpacesPath,
} from "@zeke/shared";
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
import { ada, grace, holdRequests, json, requestUrl } from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import {
  adaWorld,
  answerLate,
  homeOf,
  names,
  run,
  waitForDocs,
  waitForSpaces,
} from "./spacesWorld.ts";

/**
 * Managing a Space in the main process (`Spaces.ts`): renaming and
 * describing it, its members and roles, leaving and deleting it, each
 * applied to its home, the list and the cache at once, and each of the
 * server's refusals answered as one plain sentence (`SpaceLastEditor`,
 * `SpaceMemberNotAddable`, `SpaceActionNotAllowed`, `SpaceNotFound`, a
 * Space gone leaving the list). Moving a doc into a Space and making it
 * private again (`Docs.ts`), with the doc's refusals. And the window's
 * input checked before anything is asked.
 */

afterEach(removeCacheFolders);

const linus = "linus-id";

const listReads = (setup: ReturnType<typeof adaWorld>) =>
  setup.world.server.requests.filter(
    (request) => request.method === "GET" && request.path === workspaceSpacesPath(setup.engine),
  ).length;

describe("Managing a Space", () => {
  it.effect("renames and describes a Space: its home, the list and the cache follow", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          const renamed = yield* spaces.updateSpace(ada.id, setup.engine, setup.research.id, {
            name: "  Customer research ",
          });
          assert.strictEqual(renamed.status, "done");
          const patched = setup.world.server.requests.filter(
            (request) =>
              request.method === "PATCH" &&
              request.path === spacePath(setup.engine, setup.research.id),
          );
          // Only what changed is sent, trimmed as the server keeps it.
          assert.deepStrictEqual(JSON.parse(patched[0]?.body ?? "{}"), {
            name: "Customer research",
          });
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), ["Customer research"]);
          assert.strictEqual(homeOf(view, setup.research.id)?.details?.name, "Customer research");
          const cached = yield* cache.spaceHome(ada.id, setup.engine, setup.research.id);
          assert.strictEqual(cached?.name, "Customer research");

          const described = yield* spaces.updateSpace(ada.id, setup.engine, setup.research.id, {
            description: "Interviews and notes",
          });
          assert.strictEqual(described.status, "done");
          assert.strictEqual(
            homeOf(yield* spaces.view, setup.research.id)?.details?.description,
            "Interviews and notes",
          );
          assert.strictEqual(setup.research.name, "Customer research");

          // A name that cannot be kept is refused before anything is asked.
          const before = setup.world.server.requests.length;
          const blank = yield* spaces.updateSpace(ada.id, setup.engine, setup.research.id, {
            name: "   ",
          });
          assert.deepStrictEqual(blank, { status: "error", message: spaceNotices.badName });
          assert.strictEqual(setup.world.server.requests.length, before);
        }),
      );
    }),
  );

  it.effect("refuses renaming for a viewer, with the server's sentence", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "view"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const refused = yield* spaces.updateSpace(ada.id, setup.engine, board.id, {
            name: "Mine now",
          });
          assert.deepStrictEqual(refused, {
            status: "error",
            message: spaceNotices.spaceNotAllowed,
          });
          assert.strictEqual(board.name, "Board");
          assert.deepStrictEqual(names(yield* spaces.view), ["Board", "Research"]);
        }),
      );
    }),
  );

  it.effect("adds a member, changes a role and removes them, each in the home at once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          const added = yield* spaces.setSpaceMember(
            ada.id,
            setup.engine,
            setup.research.id,
            grace.id,
            "comment",
          );
          assert.strictEqual(added.status, "done");
          const posted = setup.world.server.requests.filter(
            (request) =>
              request.method === "POST" &&
              request.path === spaceMembersPath(setup.engine, setup.research.id),
          );
          assert.deepStrictEqual(JSON.parse(posted[0]?.body ?? "{}"), {
            userId: grace.id,
            role: "comment",
          });
          const roleOf = (view: Effect.Success<typeof spaces.view>, userId: string) =>
            homeOf(view, setup.research.id)?.details?.members.find(
              (member) => member.userId === userId,
            )?.role;
          assert.strictEqual(roleOf(yield* spaces.view, grace.id), "comment");
          assert.strictEqual((yield* spaces.view).workspace?.spaces[0]?.memberCount, 2);

          yield* spaces.setSpaceMember(ada.id, setup.engine, setup.research.id, grace.id, "edit");
          assert.strictEqual(roleOf(yield* spaces.view, grace.id), "edit");

          const removed = yield* spaces.removeSpaceMember(
            ada.id,
            setup.engine,
            setup.research.id,
            grace.id,
          );
          assert.strictEqual(removed.status, "done");
          assert.isUndefined(roleOf(yield* spaces.view, grace.id));
          assert.isFalse(setup.research.members.has(grace.id));
          assert.strictEqual((yield* spaces.view).workspace?.spaces[0]?.memberCount, 1);
        }),
      );
    }),
  );

  it.effect("keeps the last editor: lowering or leaving is refused plainly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "edit"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const refusal = { status: "error", message: spaceNotices.lastEditor } as const;
          // Ada is Research's only editor.
          assert.deepStrictEqual(
            yield* spaces.leaveSpace(ada.id, setup.engine, setup.research.id),
            refusal,
          );
          assert.deepStrictEqual(names(yield* spaces.view), ["Board", "Research"]);
          // In Board, Grace leaves Ada as its only editor: Ada cannot be lowered.
          board.members.set(grace.id, "view");
          assert.deepStrictEqual(
            yield* spaces.setSpaceMember(ada.id, setup.engine, board.id, ada.id, "view"),
            refusal,
          );
          assert.strictEqual(board.members.get(ada.id), "edit");
          // A viewer cannot manage members at all.
          board.members.set(ada.id, "view");
          board.members.set(grace.id, "edit");
          assert.deepStrictEqual(
            yield* spaces.removeSpaceMember(ada.id, setup.engine, board.id, grace.id),
            { status: "error", message: spaceNotices.spaceNotAllowed },
          );
        }),
      );
    }),
  );

  it.effect("refuses someone who cannot be added, and adds nobody", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.spaceRoutes.refuseMembers.add(linus);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const refused = yield* spaces.setSpaceMember(
            ada.id,
            setup.engine,
            setup.research.id,
            linus,
            "view",
          );
          assert.deepStrictEqual(refused, {
            status: "error",
            message: spaceNotices.memberNotAddable,
          });
          assert.isFalse(setup.research.members.has(linus));
        }),
      );
    }),
  );

  it.effect("leaves a Space: it leaves the list, its home is gone and off this computer", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "comment"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          yield* spaces.openHome(ada.id, setup.engine, board.id);
          assert.isDefined(yield* cache.spaceHome(ada.id, setup.engine, board.id));
          const left = yield* spaces.leaveSpace(ada.id, setup.engine, board.id);
          assert.deepStrictEqual(left, { status: "done", value: null });
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), ["Research"]);
          assert.isTrue(homeOf(view, board.id)?.gone);
          assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, board.id));
          assert.deepStrictEqual(
            (yield* cache.spaceList(ada.id, setup.engine))?.spaces.map((space) => space.name),
            ["Research"],
          );
        }),
      );
    }),
  );

  it.effect(
    "deletes a Space for its creator; another editor while the creator is in is refused",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "edit"]]);
        yield* run(setup, () =>
          Effect.gen(function* () {
            const spaces = yield* Spaces;
            assert.isFalse(
              (yield* spaces.view).workspace?.spaces.find((space) => space.id === board.id)
                ?.canDelete,
            );
            const refused = yield* spaces.deleteSpace(ada.id, setup.engine, board.id);
            assert.deepStrictEqual(refused, {
              status: "error",
              message: spaceNotices.spaceNotAllowed,
            });
            assert.deepStrictEqual(names(yield* spaces.view), ["Board", "Research"]);

            // Grace left: any editor may delete it now.
            board.members.delete(grace.id);
            yield* spaces.openHome(ada.id, setup.engine, board.id);
            assert.isTrue(homeOf(yield* spaces.view, board.id)?.details?.canDelete);
            assert.deepStrictEqual(yield* spaces.deleteSpace(ada.id, setup.engine, board.id), {
              status: "done",
              value: null,
            });
            const deleted = setup.world.server.requests.filter(
              (request) =>
                request.method === "DELETE" && request.path === spacePath(setup.engine, board.id),
            );
            assert.strictEqual(deleted.length, 2);
            assert.strictEqual(deleted[1]?.headers["content-type"], "application/json");
            assert.deepStrictEqual(names(yield* spaces.view), ["Research"]);
            assert.isTrue(homeOf(yield* spaces.view, board.id)?.gone);

            // Its own creator deletes Research at once.
            assert.strictEqual(
              (yield* spaces.deleteSpace(ada.id, setup.engine, setup.research.id)).status,
              "done",
            );
            assert.deepStrictEqual(names(yield* spaces.view), []);
          }),
        );
      }),
  );

  it.effect("takes a Space the server no longer has out of the list on any action", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          setup.spaceRoutes.spaces.splice(0, 1);
          const answer = yield* spaces.setSpaceMember(
            ada.id,
            setup.engine,
            setup.research.id,
            grace.id,
            "view",
          );
          assert.deepStrictEqual(answer, { status: "error", message: spaceNotices.spaceGone });
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), []);
          assert.isTrue(homeOf(view, setup.research.id)?.gone);
          assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, setup.research.id));
        }),
      );
    }),
  );
});

describe("Managing a Space while a read is out", () => {
  it.effect("keeps a rename and a new role when a home read from before them answers", () =>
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
          yield* spaces.updateSpace(ada.id, setup.engine, setup.research.id, { name: "Renamed" });
          yield* spaces.setSpaceMember(ada.id, setup.engine, setup.research.id, grace.id, "edit");
          late.release();
          yield* Fiber.join(opening);
          const view = yield* spaces.view;
          const home = homeOf(view, setup.research.id);
          assert.strictEqual(home?.details?.name, "Renamed");
          assert.strictEqual(
            home?.details?.members.find((member) => member.userId === grace.id)?.role,
            "edit",
          );
          assert.deepStrictEqual(names(view), ["Renamed"]);
          const cached = yield* cache.spaceHome(ada.id, setup.engine, setup.research.id);
          assert.strictEqual(cached?.name, "Renamed");
          assert.strictEqual(cached?.members.length, 2);
          assert.deepStrictEqual(
            (yield* cache.spaceList(ada.id, setup.engine))?.spaces.map((space) => space.name),
            ["Renamed"],
          );
        }),
      );
    }),
  );

  it.effect("never brings back a Space deleted while a rename's answer was out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          yield* spaces.openHome(ada.id, setup.engine, setup.research.id);
          // The rename commits on the server, but its answer comes late.
          const late = Promise.withResolvers<void>();
          let renamed = false;
          const answering = setup.world.server.answer;
          setup.world.server.answer = async (input, init) => {
            const renaming =
              init?.method === "PATCH" &&
              requestUrl(input).pathname === spacePath(setup.engine, setup.research.id);
            const answer = await answering(input, init);
            if (renaming) {
              renamed = true;
              await late.promise;
            }
            return answer;
          };
          const renaming = yield* Effect.forkChild(
            spaces.updateSpace(ada.id, setup.engine, setup.research.id, { name: "Renamed" }),
          );
          yield* waitForSpaces(() => renamed);
          // Another editor deletes the Space; a list read after that answers first.
          setup.spaceRoutes.spaces.splice(0, 1);
          yield* spaces.refresh(ada.id, setup.engine);
          yield* waitForSpaces((view) => homeOf(view, setup.research.id)?.gone === true);
          const reads = listReads(setup);
          late.resolve();
          assert.strictEqual((yield* Fiber.join(renaming)).status, "done");
          const view = yield* spaces.view;
          assert.deepStrictEqual(names(view), []);
          assert.isTrue(homeOf(view, setup.research.id)?.gone);
          assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, setup.research.id));
          assert.deepStrictEqual((yield* cache.spaceList(ada.id, setup.engine))?.spaces, []);
          // And the Spaces are read again, so what the server holds now wins.
          yield* TestClock.adjust("500 millis");
          yield* waitForSpaces(() => listReads(setup) > reads);
          const again = yield* waitForSpaces((latest) => latest.workspace?.reloading === false);
          assert.deepStrictEqual(names(again), []);
          assert.isTrue(homeOf(again, setup.research.id)?.gone);
        }),
      );
    }),
  );

  for (const action of ["leave", "delete"] as const) {
    it.effect(
      `never brings back a Space after ${action} when a home read from before answers`,
      () =>
        Effect.gen(function* () {
          const setup = adaWorld();
          const board = setup.spaceRoutes.addSpace(setup.engine, ada, "Board", [[grace, "edit"]]);
          yield* run(setup, () =>
            Effect.gen(function* () {
              const spaces = yield* Spaces;
              const cache = yield* Cache;
              yield* spaces.openHome(ada.id, setup.engine, board.id);
              const late = answerLate(setup, spacePath(setup.engine, board.id));
              const opening = yield* Effect.forkChild(
                spaces.openHome(ada.id, setup.engine, board.id),
              );
              yield* waitForSpaces(() => late.asked());
              const answer =
                action === "leave"
                  ? yield* spaces.leaveSpace(ada.id, setup.engine, board.id)
                  : yield* spaces.deleteSpace(ada.id, setup.engine, board.id);
              assert.strictEqual(answer.status, "done");
              late.release();
              yield* Fiber.join(opening);
              const view = yield* spaces.view;
              assert.deepStrictEqual(names(view), ["Research"]);
              assert.isTrue(homeOf(view, board.id)?.gone);
              assert.isUndefined(yield* cache.spaceHome(ada.id, setup.engine, board.id));
              assert.deepStrictEqual(
                (yield* cache.spaceList(ada.id, setup.engine))?.spaces.map((space) => space.name),
                ["Research"],
              );
            }),
          );
        }),
    );

    it.effect(`takes a Space off the cached list on ${action} while the list is the cache's`, () =>
      Effect.gen(function* () {
        const setup = adaWorld(makeCacheFolder());
        const board = setup.spaceRoutes.addSpace(setup.engine, ada, "Board", [[grace, "edit"]]);
        yield* run(setup, () => Effect.void);
        const held = holdRequests(setup.world, workspaceSpacesPath(setup.engine));
        yield* run(
          setup,
          () =>
            Effect.gen(function* () {
              const spaces = yield* Spaces;
              const cache = yield* Cache;
              assert.isTrue((yield* spaces.view).workspace?.fromCache);
              const answer =
                action === "leave"
                  ? yield* spaces.leaveSpace(ada.id, setup.engine, board.id)
                  : yield* spaces.deleteSpace(ada.id, setup.engine, board.id);
              assert.strictEqual(answer.status, "done");
              assert.isTrue((yield* spaces.view).workspace?.fromCache);
              assert.deepStrictEqual(names(yield* spaces.view), ["Research"]);
              assert.deepStrictEqual(
                (yield* cache.spaceList(ada.id, setup.engine))?.spaces.map((space) => space.name),
                ["Research"],
              );
              held.release();
            }),
          (view) => view.workspace?.fromCache === true,
        );
      }),
    );
  }

  it.effect("refuses removing a member who is the Space's last editor, plainly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "edit"]]);
      // Grace stops editing as Ada's removal of her reaches the server.
      const answering = setup.world.server.answer;
      setup.world.server.answer = async (input, init) =>
        init?.method === "DELETE" &&
        requestUrl(input).pathname === spaceMemberPath(setup.engine, board.id, grace.id)
          ? json(409, { _tag: "SpaceLastEditor", message: "A Space needs an editor." })
          : answering(input, init);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          assert.deepStrictEqual(
            yield* spaces.removeSpaceMember(ada.id, setup.engine, board.id, grace.id),
            { status: "error", message: spaceNotices.lastEditor },
          );
          assert.isTrue(board.members.has(grace.id));
          assert.deepStrictEqual(names(yield* spaces.view), ["Board", "Research"]);
        }),
      );
    }),
  );
});

describe("Moving a doc into a Space and making it private", () => {
  it.effect("moves its owner's shared doc into a Space: sharing and the public link end", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = setup.docRoutes.addDoc(setup.engine, ada, "Launch checklist");
      doc.access.set(grace.id, "view");
      doc.publicLinkUrl = "https://zeke.test/p/launch";
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* waitForDocs((view) => view.workspace?.status === "loaded");
          const moved = yield* docs.moveDocToSpace(ada.id, setup.engine, doc.id, setup.research.id);
          assert.strictEqual(moved.status, "done");
          if (moved.status !== "done") return;
          assert.strictEqual(moved.value.spaceId, setup.research.id);
          assert.deepStrictEqual(moved.value.entries, []);
          assert.isFalse(moved.value.hasPublicLink);
          const put = setup.world.server.requests.filter(
            (request) =>
              request.method === "PUT" && request.path === docSpacePlacePath(setup.engine, doc.id),
          );
          assert.deepStrictEqual(JSON.parse(put[0]?.body ?? "{}"), {
            spaceId: setup.research.id,
          });
          const listed = (yield* docs.view).workspace?.docs.find((each) => each.id === doc.id);
          assert.strictEqual(listed?.spaceId, setup.research.id);
          assert.isFalse(listed?.hasPublicLink);

          // Make private takes it back out, into Ada's Private docs.
          const made = yield* docs.makeDocPrivate(ada.id, setup.engine, doc.id);
          assert.strictEqual(made.status, "done");
          const back = (yield* docs.view).workspace?.docs.find((each) => each.id === doc.id);
          assert.isNull(back?.spaceId ?? null);
          assert.isFalse(back?.isShared);
        }),
      );
    }),
  );

  it.effect("refuses a move by someone else, or into a Space where the owner cannot edit", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "view"]]);
      const mine = setup.docRoutes.addDoc(setup.engine, ada, "Mine");
      const hers = setup.docRoutes.addDoc(setup.engine, grace, "Hers");
      hers.access.set(ada.id, "edit");
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* waitForDocs((view) => view.workspace?.status === "loaded");
          assert.deepStrictEqual(
            yield* docs.moveDocToSpace(ada.id, setup.engine, hers.id, setup.research.id),
            { status: "error", message: docNotices.notAllowed },
          );
          assert.deepStrictEqual(
            yield* docs.moveDocToSpace(ada.id, setup.engine, mine.id, board.id),
            { status: "error", message: docNotices.spaceNotAllowed },
          );
          const notIn = setup.spaceRoutes.addSpace(setup.engine, grace, "Grace's own");
          assert.deepStrictEqual(
            yield* docs.moveDocToSpace(ada.id, setup.engine, mine.id, notIn.id),
            { status: "error", message: docNotices.spaceGone },
          );
          assert.isNull(mine.spaceId ?? null);
          assert.deepStrictEqual(yield* docs.makeDocPrivate(ada.id, setup.engine, hers.id), {
            status: "error",
            message: docNotices.notAllowed,
          });
        }),
      );
    }),
  );
});

describe("the Space management IPC", () => {
  it.effect("checks the window's input before anything is asked", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeSpacesIpcHandlers;
          const docHandlers = yield* makeDocsIpcHandlers;
          const before = setup.world.server.requests.length;
          const place = { accountId: ada.id, workspaceId: setup.engine };
          const notValid = { status: "error", message: notValidSentence } as const;
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.updateSpace]({ ...place, spaceId: "nope", edit: {} }),
            notValid,
          );
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.setSpaceMember]({
              ...place,
              spaceId: setup.research.id,
              userId: grace.id,
              role: "owner",
            }),
            notValid,
          );
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.removeSpaceMember]({ ...place, spaceId: setup.research.id }),
            notValid,
          );
          assert.deepStrictEqual(yield* handlers[IpcChannel.leaveSpace]({ ...place }), notValid);
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.deleteSpace]({ ...place, spaceId: 3 }),
            notValid,
          );
          assert.deepStrictEqual(
            yield* docHandlers[IpcChannel.moveDocToSpace]({
              ...place,
              docId: "not a uuid",
              spaceId: setup.research.id,
            }),
            notValid,
          );
          // An edit that changes nothing.
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.updateSpace]({
              ...place,
              spaceId: setup.research.id,
              edit: {},
            }),
            notValid,
          );
          // A member id that could name another URL path.
          for (const userId of ["", ".", "..", "a/b", "a\\b", "x".repeat(101)]) {
            assert.deepStrictEqual(
              yield* handlers[IpcChannel.setSpaceMember]({
                ...place,
                spaceId: setup.research.id,
                userId,
                role: "view",
              }),
              notValid,
            );
            assert.deepStrictEqual(
              yield* handlers[IpcChannel.removeSpaceMember]({
                ...place,
                spaceId: setup.research.id,
                userId,
              }),
              notValid,
            );
          }
          assert.strictEqual(setup.world.server.requests.length, before);

          const added = yield* handlers[IpcChannel.setSpaceMember]({
            ...place,
            spaceId: setup.research.id,
            userId: grace.id,
            role: "view",
          });
          assert.strictEqual(added.status, "done");
          if (added.status !== "done") return;
          // Encoded for the window: dates as strings.
          assert.strictEqual(typeof added.value.createdAt, "string");
          assert.deepStrictEqual(
            added.value.members.map((member) => member.role),
            ["edit", "view"],
          );
        }),
      );
    }),
  );
});
