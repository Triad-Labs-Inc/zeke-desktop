import { assert, describe, it } from "@effect/vitest";
import { type LiveNotice, SpaceSummary, type SpacesView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { Spaces } from "../src/main/spaces/Spaces.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  spacesFor,
  spacesViewOf,
  withHereNow,
  withHereNowSaid,
  withoutSpace,
  withSpacesLoaded,
} from "../src/main/spaces/spacesLists.ts";
import { ada, grace, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaWorld, run, type Setup, waitForSpaces } from "./spacesWorld.ts";

/**
 * "Here now" in the main process (`Spaces.ts`, `spacesLists.ts`): how many
 * people have each of the Spaces' documents open, from the workspace's
 * live connection alone, held in memory and never in this computer's cache.
 */

afterEach(removeCacheFolders);

const docId = "d-plan";

/** Every open live socket of the workspace (the Engine unless named) hears `notice`. */
const tell = (setup: Setup, notice: LiveNotice, workspaceId = setup.engine) =>
  Effect.gen(function* () {
    for (const socket of setup.liveWorld.room.openSockets(workspaceId)) {
      socket.notify(notice);
    }
    yield* settle;
  });

const hereNowOf = (view: SpacesView) => view.workspace?.hereNow ?? [];

describe("here now, in the main process", () => {
  it.effect("keeps each count the room says, takes it away at 0, and never caches it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const spaceId = setup.research.id;
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId, docId, count: 2 });
          let view = yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);
          assert.deepStrictEqual(hereNowOf(view), [{ docId, spaceId, count: 2 }]);

          // A Space the person's list does not have never shows a count.
          yield* tell(setup, {
            _tag: "SpaceDocHereNow",
            spaceId: "s-not-listed",
            docId: "d-other",
            count: 3,
          });
          view = yield* Effect.flatMap(Spaces, (spaces) => spaces.view);
          assert.deepStrictEqual(hereNowOf(view), [{ docId, spaceId, count: 2 }]);

          // Only the Spaces list goes to this computer's cache.
          const cached = yield* Effect.flatMap(Cache, (cache) =>
            cache.spaceList(ada.id, setup.engine),
          );
          assert.notInclude(JSON.stringify(cached ?? {}), docId);

          yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId, docId, count: 0 });
          view = yield* waitForSpaces((latest) => hereNowOf(latest).length === 0);
          assert.deepStrictEqual(hereNowOf(view), []);
        }),
      );
    }),
  );

  it.effect("takes every count from each Hello, so a reconnect starts afresh", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const spaceId = setup.research.id;
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* tell(setup, {
            _tag: "Hello",
            protocolVersion: 1,
            people: [],
            hereNow: [{ spaceId, docId, count: 1 }],
          });
          yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);
          // A room that restarted says none: the count left over goes.
          yield* tell(setup, { _tag: "Hello", protocolVersion: 1, people: [], hereNow: [] });
          yield* waitForSpaces((latest) => hereNowOf(latest).length === 0);
          // An older server's Hello says nothing of counts: none either.
          yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId, docId, count: 4 });
          yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);
          yield* tell(setup, { _tag: "Hello", protocolVersion: 1, people: [] });
          const view = yield* waitForSpaces((latest) => hereNowOf(latest).length === 0);
          assert.deepStrictEqual(hereNowOf(view), []);
        }),
      );
    }),
  );

  it.effect("drops the counts of a Space the person leaves", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "view"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId: board.id, docId, count: 2 });
          yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);
          const spaces = yield* Spaces;
          const left = yield* spaces.leaveSpace(ada.id, setup.engine, board.id);
          assert.strictEqual(left.status, "done");
          const view = yield* spaces.view;
          assert.deepStrictEqual(hereNowOf(view), []);
        }),
      );
    }),
  );
});

describe("here now, across workspaces and Spaces", () => {
  it.effect(
    "shows a workspace's counts at once on coming back to it, and those heard while away",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const spaceId = setup.research.id;
        const workshop = setup.world.server.addWorkspace("Workshop", [[ada, "owner"]]);
        const bench = setup.spaceRoutes.addSpace(workshop, ada, "Bench");
        yield* run(setup, () =>
          Effect.gen(function* () {
            const workspaces = yield* Workspaces;
            yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId, docId, count: 2 });
            yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);

            yield* workspaces.select(ada.id, workshop);
            yield* waitForSpaces(
              (latest) =>
                latest.workspace?.workspaceId === workshop && latest.workspace.status === "loaded",
            );
            // Heard on the Engine's connection while the Workshop is on screen.
            yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId, docId: "d-deck", count: 1 });
            yield* tell(
              setup,
              { _tag: "SpaceDocHereNow", spaceId: bench.id, docId: "d-bench", count: 3 },
              workshop,
            );
            const away = yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);
            assert.deepStrictEqual(hereNowOf(away), [
              { docId: "d-bench", spaceId: bench.id, count: 3 },
            ]);

            yield* workspaces.select(ada.id, setup.engine);
            const back = yield* waitForSpaces(
              (latest) =>
                latest.workspace?.workspaceId === setup.engine &&
                latest.workspace.status === "loaded",
            );
            // Before any new Hello: what was kept, the count heard while away included.
            assert.deepStrictEqual(
              hereNowOf(back).toSorted((a, b) => a.docId.localeCompare(b.docId)),
              [
                { docId: "d-deck", spaceId, count: 1 },
                { docId, spaceId, count: 2 },
              ],
            );
          }),
        );
      }),
  );

  it.effect("never shows a stale count for a Space the person is added to again", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "view"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* tell(setup, { _tag: "SpaceDocHereNow", spaceId: board.id, docId, count: 2 });
          yield* waitForSpaces((latest) => hereNowOf(latest).length === 1);
          // Grace takes Ada out: the room stops telling her of Board, and
          // never says 0 to her.
          board.members.delete(ada.id);
          yield* tell(setup, { _tag: "SpacesChanged" });
          yield* TestClock.adjust("500 millis");
          yield* waitForSpaces(
            (latest) => !(latest.workspace?.spaces ?? []).some((space) => space.id === board.id),
          );
          // Added back: the list has Board again, but not its old count.
          board.members.set(ada.id, "view");
          yield* tell(setup, { _tag: "SpacesChanged" });
          yield* TestClock.adjust("500 millis");
          const view = yield* waitForSpaces((latest) =>
            (latest.workspace?.spaces ?? []).some((space) => space.id === board.id),
          );
          assert.deepStrictEqual(hereNowOf(view), []);
        }),
      );
    }),
  );
});

describe("here now, as plain rules", () => {
  const summary = Schema.decodeSync(SpaceSummary);
  const research = summary(fakeSpaceSummary("s-research", "Research"));
  const board = summary(fakeSpaceSummary("s-board", "Board"));
  const listed = withSpacesLoaded(spacesFor("ada-id", "w-engine"), 1, [research, board]);

  it("starts with none in every workspace", () => {
    assert.strictEqual(spacesFor("ada-id", "w-other").hereNow.size, 0);
    assert.deepStrictEqual(spacesViewOf(spacesFor("ada-id", "w-other")).workspace?.hereNow, []);
  });

  it("ignores a late 0 for the Space a doc moved away from", () => {
    const moved = withHereNow(withHereNow(listed, { spaceId: research.id, docId, count: 1 }), {
      spaceId: board.id,
      docId,
      count: 2,
    });
    const late = withHereNow(moved, { spaceId: research.id, docId, count: 0 });
    assert.deepStrictEqual(spacesViewOf(late).workspace?.hereNow, [
      { docId, spaceId: board.id, count: 2 },
    ]);
  });

  it("shows only the listed Spaces' counts, and one that came before its list once it is listed", () => {
    const counted = withHereNowSaid(listed, [
      { spaceId: research.id, docId, count: 1 },
      { spaceId: board.id, docId: "d-deck", count: 3 },
    ]);
    const shown = (state: typeof listed) =>
      (spacesViewOf(state).workspace?.hereNow ?? []).map((here) => here.docId);
    assert.deepStrictEqual(shown(withSpacesLoaded(counted, 2, [research])), [docId]);
    assert.deepStrictEqual(shown(withoutSpace(counted, 3, research.id)), ["d-deck"]);
    // A count heard while an older list read was on its way, before the new Space was in it.
    const early = withHereNow(withSpacesLoaded(listed, 4, [research]), {
      spaceId: board.id,
      docId: "d-deck",
      count: 2,
    });
    assert.deepStrictEqual(shown(early), []);
    assert.deepStrictEqual(shown(withSpacesLoaded(early, 5, [research, board])), ["d-deck"]);
  });
});
