import { assert, describe, it } from "@effect/vitest";
import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { ChannelId } from "@zeke/shared";
import { studioSheetsSchemaVersion, type StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { Effect, Fiber, Layer, Logger, Random } from "effect";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { BoardCards, BoardCardsListener } from "../src/main/docs/BoardCards.ts";
import { Docs, type ListedDocs } from "../src/main/docs/Docs.ts";
import { WorkbookCalc } from "../src/main/docs/WorkbookCalc.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import type { BoardCardsChangedEvent, BoardCardSource } from "../src/whiteboardIpc.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  scheme,
  sealForTest,
  serverAddress,
  settle,
  waitForView,
} from "./accountsFakes.ts";
import { cardUuid, docCard, messageCard } from "./boardCardFixtures.ts";
import { type BoardCardRoutes, installBoardCardRoutes } from "./boardCardsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld } from "./channelsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld } from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * What a whiteboard's cards show, in the main process: asked of the server
 * for the person signed in, kept in memory for the workspace on screen
 * alone, and let go of when access, the workspace or the board goes.
 */

afterEach(removeCacheFolders);

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };
const viewId = "90000000-0000-4000-8000-000000000001";
const secret = "Salaries go up in March";

const doc = (n: number) => ({ kind: "doc", docId: cardUuid(n) }) as const;
const message = (n: number) =>
  ({ kind: "message", channelId: cardUuid(900), messageId: cardUuid(n) }) as const;

interface World {
  readonly routes: BoardCardRoutes;
  readonly server: ReturnType<typeof makeWorld>["server"];
  readonly world: ReturnType<typeof makeWorld>;
  readonly liveWorld: LiveWorld;
  readonly engine: string;
  readonly other: string;
  readonly cacheFolder: string;
  readonly changes: Array<BoardCardsChangedEvent>;
  readonly logs: Array<string>;
  /** The server lists these docs of a workspace now. */
  readonly listDocs: (workspaceId: string, ...ns: ReadonlyArray<number>) => Effect.Effect<void>;
}

const run = <A, E>(
  use: (world: World) => Effect.Effect<A, E, BoardCards | Workspaces | WorkbookCalc>,
) => {
  const cacheFolder = makeCacheFolder();
  const world = makeWorld({ cache: Cache.layer({ folder: cacheFolder }) });
  installMemberRoutes(world.server);
  installMessageRoutes(world.server, installChannelRoutes(world.server));
  const liveWorld = makeLiveWorld(world);
  const routes = installBoardCardRoutes(world.server);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(world.server.addSession(ada)) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const other = world.server.addWorkspace("Other", [[ada, "owner"]]);
  const changes: Array<BoardCardsChangedEvent> = [];
  const logs: Array<string> = [];
  const collectLogs = Logger.make((options) => {
    logs.push(JSON.stringify(Logger.formatStructured.log(options)));
  });
  const followers: Array<(listed: ListedDocs) => Effect.Effect<void>> = [];
  const docs = Layer.mock(Docs, {
    follow: (follower) => Effect.sync(() => void followers.push(follower)),
  });
  const listDocs = (workspaceId: string, ...ns: ReadonlyArray<number>) =>
    Effect.forEach(
      followers,
      (follower) => follower({ accountId: ada.id, workspaceId, docIds: new Set(ns.map(cardUuid)) }),
      { discard: true },
    );
  const server = ServerApi.layer({ serverAddress, scheme, fetch: world.server.fetch });
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* (yield* Workspaces).select(ada.id, engine);
    return yield* use({
      routes,
      server: world.server,
      world,
      liveWorld,
      engine,
      other,
      cacheFolder,
      changes,
      logs,
      listDocs,
    });
  }).pipe(
    Effect.provide(
      BoardCards.layer({ serverAddress }).pipe(
        Layer.provide([
          server,
          docs,
          Layer.succeed(
            BoardCardsListener,
            BoardCardsListener.of({
              changed: (event) => Effect.sync(() => void changes.push(event)),
            }),
          ),
        ]),
        Layer.provideMerge(WorkbookCalc.layer()),
        Layer.provideMerge(
          liveLayer(
            world,
            makeWorkspacesWorld(),
            makeMembersWorld(),
            makeChannelsWorld(),
            makeMessagesWorld(),
            liveWorld,
          ),
        ),
        Layer.provideMerge(Logger.layer([collectLogs])),
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
  );
};

const load = (workspaceId: string, sources: ReadonlyArray<BoardCardSource>) =>
  Effect.flatMap(BoardCards, (cards) => cards.load({ accountId: ada.id, workspaceId, sources }));

const titled = (title: string) => (answer: unknown) => JSON.stringify(answer).includes(title);

const workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s1",
      name: "Retention",
      index: 0,
      cells: {
        B2: { input: "Day", style: { bold: true } },
        C2: { input: "Still using it", style: { bold: true } },
        B3: { input: "1" },
        C3: { input: "=0.5*2", numberFormat: "0%" },
        B4: { input: "7" },
        C4: { input: "=C3*0.31", numberFormat: "0%" },
        B5: { input: "8" },
        C5: { input: "=1/0" },
      },
    },
    { sheetId: "s2", name: "Private pay", index: 1, cells: { A1: { input: secret } } },
  ],
  charts: [
    {
      id: "c1",
      sheetId: "s1",
      kind: "line",
      title: "Week one",
      categoriesRange: "B3:B4",
      seriesRanges: [{ id: "r", name: "Still here", range: "C3:C4" }],
    },
  ],
};

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "one", title: "Q4 review", notes: secret, elements: [] },
    {
      id: "two",
      notes: `${secret} again`,
      elements: [
        { ...newStudioSlideTextBox("text"), paragraphs: [{ runs: [{ text: "What we learned" }] }] },
      ],
    },
  ],
};

describe("what a whiteboard's cards show", () => {
  it.live("answers each source in order, one that is locked hiding no other", () =>
    run(({ routes, engine }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), "Exit interviews"));
        routes.add(messageCard(cardUuid(900), cardUuid(3), "It hadn't."));
        const answers = yield* load(engine, [doc(1), doc(2), message(3), message(4)]);
        assert.deepStrictEqual(
          answers.map((answer) =>
            "card" in answer ? Object.entries(answer.card)[0]?.[1] : answer.status,
          ),
          [
            "WhiteboardDocCard",
            "WhiteboardCardLocked",
            "WhiteboardMessageCard",
            "WhiteboardCardLocked",
          ],
        );
      }),
    ),
  );

  it.live("locks a document asked for as another kind, as one that never was", () =>
    run(({ routes, engine }) =>
      Effect.gen(function* () {
        routes.add(docCard("sheets", cardUuid(1), "Salary plan"));
        const answers = yield* load(engine, [
          { kind: "doc", docId: cardUuid(1) },
          { kind: "slides", docId: cardUuid(1) },
          { kind: "doc", docId: cardUuid(77) },
        ]);
        const locked = { status: "current", card: { _tag: "WhiteboardCardLocked" } } as const;
        assert.deepStrictEqual(answers, [locked, locked, locked]);
      }),
    ),
  );

  it.live("joins two boards asking for the same card", () =>
    run(({ routes, engine, world }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), "Exit interviews"));
        const held = holdRequests(world, `/api/workspaces/${engine}/whiteboard-cards`);
        const first = yield* Effect.forkChild(load(engine, [doc(1), doc(2)]));
        yield* waitUntil("the first request", () => held.held() === 1);
        const second = yield* Effect.forkChild(load(engine, [doc(1), doc(3)]));
        yield* waitUntil("the second request", () => held.held() === 2);
        held.release();
        const answers = [...(yield* Fiber.join(first)), ...(yield* Fiber.join(second))];
        assert.lengthOf(answers.filter(titled("Exit interviews")), 2);
        assert.deepStrictEqual(
          routes.asked.toSorted((a, b) => b.length - a.length),
          [[`doc ${cardUuid(1)}`, `doc ${cardUuid(2)}`], [`doc ${cardUuid(3)}`]],
        );
      }),
    ),
  );

  it.live("shows the last answer of the session while the server is out of reach", () =>
    run(({ routes, server, engine }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), "Exit interviews"));
        yield* load(engine, [doc(1), doc(2)]);
        server.mode = "down";
        const [known, locked, unknown] = yield* load(engine, [doc(1), doc(2), doc(3)]);
        assert.strictEqual(known?.status, "last");
        assert.isTrue(titled("Exit interviews")(known!));
        assert.deepStrictEqual(locked, { status: "last", card: { _tag: "WhiteboardCardLocked" } });
        assert.deepStrictEqual(unknown, { status: "failed" });
      }),
    ),
  );

  it.live("forgets a card the person lost, offline too", () =>
    run(({ routes, server, engine }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), secret));
        yield* load(engine, [doc(1)]);
        routes.cards.clear();
        const [locked] = yield* load(engine, [doc(1)]);
        assert.deepStrictEqual(locked, {
          status: "current",
          card: { _tag: "WhiteboardCardLocked" },
        });
        server.mode = "down";
        const [after] = yield* load(engine, [doc(1)]);
        assert.isFalse(titled(secret)(after!));
      }),
    ),
  );

  it.live("locks every card once the person is no longer in the workspace, asked for or not", () =>
    run(({ routes, server, engine }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), secret));
        routes.add(docCard("doc", cardUuid(2), secret));
        yield* load(engine, [doc(1), doc(2)]);
        routes.isMember = false;
        assert.deepStrictEqual(yield* load(engine, [doc(1)]), [
          { status: "current", card: { _tag: "WhiteboardCardLocked" } },
        ]);
        server.mode = "down";
        assert.deepStrictEqual(yield* load(engine, [doc(2)]), [{ status: "failed" }]);
      }),
    ),
  );

  it.live("locks every card once a document's own read says the workspace is gone", () =>
    run(({ routes, server, engine }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(2), secret));
        yield* load(engine, [doc(2)]);
        routes.isMember = false;
        const cards = yield* BoardCards;
        const parts = yield* cards.loadParts({
          accountId: ada.id,
          workspaceId: engine,
          viewId,
          docId: cardUuid(1),
          kind: "sheets",
          parts: [{}],
        });
        assert.strictEqual(parts.status, "locked");
        server.mode = "down";
        assert.deepStrictEqual(yield* load(engine, [doc(2)]), [{ status: "failed" }]);
      }),
    ),
  );

  it.live("forgets a doc that left the docs list before it is asked for again", () =>
    run(({ routes, server, engine, other, listDocs }) =>
      Effect.gen(function* () {
        for (const n of [1, 2]) routes.add(docCard("doc", cardUuid(n), `${secret} ${n}`));
        routes.add(messageCard(cardUuid(900), cardUuid(3), secret));
        yield* load(engine, [doc(1), doc(2), doc(4), message(3)]);
        yield* listDocs(other);
        yield* listDocs(engine, 2);
        server.mode = "down";
        const answers = yield* load(engine, [doc(1), doc(2), doc(4), message(3)]);
        assert.deepStrictEqual(
          answers.map(({ status }) => status),
          ["failed", "last", "last", "last"],
        );
      }),
    ),
  );

  it.live(
    "keeps no answer on its way for a doc that left the list, but one for a doc never on it",
    () =>
      run(({ routes, server, engine, world, listDocs }) =>
        Effect.gen(function* () {
          for (const n of [1, 2]) routes.add(docCard("doc", cardUuid(n), secret));
          yield* listDocs(engine, 1);
          const held = holdRequests(world, `/api/workspaces/${engine}/whiteboard-cards`);
          const asked = yield* Effect.forkChild(load(engine, [doc(1), doc(2)]));
          yield* waitUntil("the request", () => held.held() === 1);
          yield* listDocs(engine);
          // Asked for anew rather than joined to the answer from before.
          const again = yield* Effect.forkChild(load(engine, [doc(1)]));
          yield* waitUntil("another request", () => held.held() === 2);
          held.release();
          const [gone, linked] = yield* Fiber.join(asked);
          assert.deepStrictEqual(gone, { status: "failed" });
          assert.strictEqual(linked?.status, "current");
          assert.strictEqual((yield* Fiber.join(again))[0]?.status, "current");
          server.mode = "down";
          assert.strictEqual((yield* load(engine, [doc(2)]))[0]?.status, "last");
        }),
      ),
  );

  it.live("forgets every message once channels changed, and keeps none on its way", () =>
    run(({ routes, server, engine, world, liveWorld, changes }) =>
      Effect.gen(function* () {
        yield* waitUntil("a connection", () => liveWorld.room.openSockets(engine).length > 0);
        routes.add(docCard("doc", cardUuid(1), "Plan"));
        for (const n of [3, 4]) routes.add(messageCard(cardUuid(900), cardUuid(n), secret));
        yield* load(engine, [doc(1), message(3)]);
        yield* settle;
        const held = holdRequests(world, `/api/workspaces/${engine}/whiteboard-cards`);
        const asked = yield* Effect.forkChild(load(engine, [message(4)]));
        yield* waitUntil("the request", () => held.held() === 1);
        changes.length = 0;
        liveWorld.room.openSockets(engine)[0]!.notify({ _tag: "ChannelsChanged" });
        yield* waitUntil("a change", () => changes.length > 0);
        held.release();
        assert.deepStrictEqual(yield* Fiber.join(asked), [{ status: "failed" }]);
        server.mode = "down";
        const answers = yield* load(engine, [doc(1), message(3), message(4)]);
        assert.deepStrictEqual(
          answers.map(({ status }) => status),
          ["last", "failed", "failed"],
        );
      }),
    ),
  );

  it.live("answers nothing of a workspace that is not on screen, and forgets the one left", () =>
    run(({ routes, server, engine, other }) =>
      Effect.gen(function* () {
        const workspaces = yield* Workspaces;
        routes.add(docCard("doc", cardUuid(1), secret));
        yield* load(engine, [doc(1)]);
        assert.deepStrictEqual(yield* load(other, [doc(1)]), [{ status: "failed" }]);
        yield* workspaces.select(ada.id, other);
        assert.deepStrictEqual(yield* load(engine, [doc(1)]), [{ status: "failed" }]);
        yield* workspaces.select(ada.id, engine);
        server.mode = "down";
        assert.deepStrictEqual(yield* load(engine, [doc(1)]), [{ status: "failed" }]);
      }),
    ),
  );

  it.live("drops an answer that arrives after the workspace changed", () =>
    run(({ routes, engine, other, world }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), secret));
        const held = holdRequests(world, `/api/workspaces/${engine}/whiteboard-cards`);
        const asked = yield* Effect.forkChild(load(engine, [doc(1)]));
        yield* waitUntil("the request", () => held.held() === 1);
        yield* (yield* Workspaces).select(ada.id, other);
        held.release();
        assert.deepStrictEqual(yield* Fiber.join(asked), [{ status: "failed" }]);
      }),
    ),
  );

  it.live("tells the window when a card's message or its channel may have changed", () =>
    run(({ routes, engine, liveWorld, changes }) =>
      Effect.gen(function* () {
        const notify = (notice: Parameters<(typeof liveWorld.room.sockets)[0]["notify"]>[0]) =>
          liveWorld.room.openSockets(engine)[0]!.notify(notice);
        yield* waitUntil("a connection", () => liveWorld.room.openSockets(engine).length > 0);
        routes.add(messageCard(cardUuid(900), cardUuid(3), "It hadn't."));
        yield* load(engine, [message(3)]);
        yield* settle;
        changes.length = 0;
        const channelId = ChannelId.make(cardUuid(900));
        notify({ _tag: "MessagesChanged", channelId, change: 4, reactionOnly: true });
        notify({ _tag: "MessagesChanged", channelId, change: 5 });
        yield* waitUntil("a change", () => changes.length > 0);
        assert.deepStrictEqual(changes, [
          { accountId: ada.id, workspaceId: engine, channelIds: [cardUuid(900)] },
        ]);
        notify({ _tag: "ChannelsChanged" });
        yield* waitUntil("a second change", () => changes.length > 1);
        assert.strictEqual(changes[1]?.channelIds, null);
      }),
    ),
  );

  it.live("writes no content to the disk or the log", () =>
    run(({ routes, server, engine, cacheFolder, logs }) =>
      Effect.gen(function* () {
        routes.add(docCard("doc", cardUuid(1), secret, { preview: secret }));
        routes.add(messageCard(cardUuid(900), cardUuid(3), secret));
        routes.states.set(`sheets ${cardUuid(5)}`, new TextEncoder().encode(secret));
        routes.states.set(`slides ${cardUuid(6)}`, deckToYjsUpdate(deck));
        yield* load(engine, [doc(1), message(3)]);
        yield* parts(engine, "sheets", 5, [{}]);
        yield* parts(engine, "slides", 6, [{}]);
        server.mode = "down";
        yield* load(engine, [doc(1), message(3)]);
        yield* parts(engine, "slides", 6, [{}]);
        const onDisk = readdirSync(cacheFolder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "latin1"));
        assert.isNotEmpty(onDisk);
        for (const text of [...onDisk, ...logs]) assert.notInclude(text, secret);
        assert.isNotEmpty(logs);
        for (const line of logs) assert.notInclude(line, cardUuid(5));
      }),
    ),
  );
});

const parts = (
  workspaceId: string,
  kind: "sheets" | "slides",
  n: number,
  wanted: ReadonlyArray<{ readonly chartId?: string; readonly slideId?: string }>,
  view = viewId,
) =>
  Effect.flatMap(BoardCards, (cards) =>
    cards.loadParts({
      accountId: ada.id,
      workspaceId,
      viewId: view,
      docId: cardUuid(n),
      kind,
      parts: wanted,
    }),
  );

describe("the parts of a deck or a sheet", () => {
  it.live(
    "are the sheet's calculated top cells, a range, a chart, or what is left of a lost one",
    () =>
      run(({ routes, engine }) =>
        Effect.gen(function* () {
          routes.states.set(`sheets ${cardUuid(1)}`, workbookToYjsUpdate(workbook));
          const cards = yield* BoardCards;
          const answer = yield* cards.loadParts({
            accountId: ada.id,
            workspaceId: engine,
            viewId,
            docId: cardUuid(1),
            kind: "sheets",
            parts: [
              {},
              { sheetId: "s1", range: "C4" },
              { chartId: "c1" },
              { chartId: "gone" },
              { sheetId: "gone", range: "A1:A1" },
            ],
          });
          if (answer.status !== "done") {
            assert.fail("not done");
          }
          const texts = answer.parts.map((part) =>
            part.kind === "cells" ? part.rows.map((row) => row.map(({ text }) => text)) : part.kind,
          );
          const top = [
            ["Day", "Still using it"],
            ["1", "100%"],
            ["7", "31%"],
            ["8", "#DIV/0!"],
          ];
          assert.deepStrictEqual(texts, [top, [["31%"]], "chart", top, top]);
          const [, , chart] = answer.parts;
          assert.deepStrictEqual(
            chart?.kind === "chart" ? chart.chart.series[0]?.values : null,
            [1, 0.31],
          );
          assert.deepStrictEqual(answer.contents, {
            kind: "sheets",
            sheets: [
              { id: "s1", name: "Retention" },
              { id: "s2", name: "Private pay" },
            ],
            charts: [{ id: "c1", title: "Week one" }],
          });
          assert.notInclude(JSON.stringify(answer), secret);
          assert.lengthOf(routes.statesAsked, 1);
        }),
      ),
  );

  it.live("never carry a slide's speaker notes", () =>
    run(({ routes, engine }) =>
      Effect.gen(function* () {
        routes.states.set(`slides ${cardUuid(1)}`, deckToYjsUpdate(deck));
        const answer = yield* parts(engine, "slides", 1, [
          {},
          { slideId: "two" },
          { slideId: "x" },
        ]);
        if (answer.status !== "done") {
          assert.fail("not done");
        }
        assert.deepStrictEqual(
          answer.parts.map((part) => (part.kind === "slide" ? [part.slide.id, part.number] : null)),
          [
            ["one", 1],
            ["two", 2],
            ["one", 1],
          ],
        );
        assert.deepStrictEqual(answer.contents, {
          kind: "slides",
          slides: [
            { id: "one", title: "Q4 review" },
            { id: "two", title: "What we learned" },
          ],
        });
        assert.notInclude(JSON.stringify(answer), secret);
        assert.notInclude(JSON.stringify(answer), "notes");
      }),
    ),
  );

  it.live(
    "are locked for one the person may not open, and only failed for one that does not read",
    () =>
      run(({ routes, engine, server }) =>
        Effect.gen(function* () {
          routes.states.set(`sheets ${cardUuid(1)}`, new Uint8Array([1, 2, 3]));
          routes.states.set(`sheets ${cardUuid(3)}`, null);
          assert.deepStrictEqual(yield* parts(engine, "sheets", 1, [{}]), { status: "failed" });
          assert.deepStrictEqual(yield* parts(engine, "sheets", 2, [{}]), { status: "locked" });
          const empty = yield* parts(engine, "sheets", 3, [{}]);
          assert.deepStrictEqual(empty.status === "done" ? empty.parts : null, [{ kind: "empty" }]);
          routes.formatVersion = 99;
          assert.deepStrictEqual(yield* parts(engine, "sheets", 3, [{}]), { status: "failed" });
          server.mode = "down";
          assert.deepStrictEqual(yield* parts(engine, "sheets", 3, [{}]), { status: "failed" });
        }),
      ),
  );

  it.live("are read one document at a time, and no more once the board closed", () =>
    run(({ routes, engine }) =>
      Effect.gen(function* () {
        const cards = yield* BoardCards;
        for (const n of [1, 2, 3, 4]) {
          routes.states.set(`slides ${cardUuid(n)}`, deckToYjsUpdate(deck));
        }
        const hold = Promise.withResolvers<void>();
        routes.holdStates = hold.promise;
        const other = "90000000-0000-4000-8000-000000000002";
        const [first, second, third] = [
          yield* Effect.forkChild(parts(engine, "slides", 1, [{}])),
          yield* Effect.forkChild(parts(engine, "slides", 2, [{}])),
          yield* Effect.forkChild(parts(engine, "slides", 3, [{}], other)),
        ];
        yield* waitUntil("the first document", () => routes.reading === 1);
        yield* settle;
        assert.lengthOf(routes.statesAsked, 1);
        yield* cards.leave(viewId);
        assert.deepStrictEqual(yield* Fiber.join(first), { status: "failed" });
        assert.deepStrictEqual(yield* Fiber.join(second), { status: "failed" });
        assert.strictEqual(routes.aborted, 1);
        hold.resolve();
        assert.strictEqual((yield* Fiber.join(third)).status, "done");
        assert.notInclude(routes.statesAsked, `slides ${cardUuid(2)}`);
      }),
    ),
  );
});

describe("a pasted link", () => {
  it.live("names a doc or message of this server and workspace, and nothing else", () =>
    run(({ engine, other }) =>
      Effect.gen(function* () {
        const cards = yield* BoardCards;
        const docLink = `${serverAddress}/workspaces/${engine}/docs/${cardUuid(1)}`;
        const messageLink = `${serverAddress}/workspaces/${engine}/channels/${cardUuid(2)}/messages/${cardUuid(3)}`;
        assert.deepStrictEqual(yield* cards.readLink(engine, docLink), {
          kind: "doc",
          docId: cardUuid(1),
        });
        assert.deepStrictEqual(yield* cards.readLink(engine, messageLink), {
          kind: "message",
          channelId: cardUuid(2),
          messageId: cardUuid(3),
        });
        for (const link of [
          docLink.replace(serverAddress, "https://evil.example"),
          docLink.replace("http://", "http://localhost:1337@evil.example/"),
          `${docLink}?to=evil`,
          `javascript:${docLink}`,
          `${serverAddress}/workspaces/${engine}/docs/../../x`,
        ]) {
          assert.isNull(yield* cards.readLink(engine, link), link);
        }
        assert.isNull(yield* cards.readLink(other, docLink));
      }),
    ),
  );
});
