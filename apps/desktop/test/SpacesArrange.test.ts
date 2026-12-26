import { assert, describe, it } from "@effect/vitest";
import {
  docFolderPositionPath,
  docPositionPath,
  docSpaceFolderPath,
  docSpacePlacePath,
  spaceFolderPath,
  spaceFolderPositionPath,
  spaceFoldersPath,
  spacePositionPath,
  workspaceDocsPath,
  workspaceSpacesPath,
} from "@zeke/shared";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { docNotices } from "../src/main/docs/docNotices.ts";
import { Docs, docsReloadDelay } from "../src/main/docs/Docs.ts";
import { makeDocsIpcHandlers, notValidSentence } from "../src/main/docs/docsIpc.ts";
import { Spaces, spacesReloadDelay } from "../src/main/spaces/Spaces.ts";
import { makeSpacesIpcHandlers } from "../src/main/spaces/spacesIpc.ts";
import { ada, grace, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import {
  adaWorld,
  homeOf,
  names,
  run,
  type Setup,
  waitForDocs,
  waitForSpaces,
} from "./spacesWorld.ts";

/**
 * Arranging in the main process: a doc, a folder or a Space put after
 * another (`Docs.ts`, `Spaces.ts`), a Space's folders, and a document made
 * in or moved into one. What the server is asked, what the lists and the
 * cache then hold, that a refusal reads the lists again, and that the
 * window's input is checked first.
 */

afterEach(removeCacheFolders);

/** A world whose server keeps the order. */
const orderedWorld = () => {
  const setup = adaWorld();
  setup.docRoutes.ordered = true;
  return setup;
};

const sent = (setup: Setup, method: string, path: string) =>
  setup.world.server.requests
    .filter((request) => request.method === method && request.path === path)
    .map((request) => JSON.parse(request.body ?? "null") as unknown);

const reads = (setup: Setup, path: string) => sent(setup, "GET", path).length;

const loadedDocs = waitForDocs(
  (view) => view.workspace?.status === "loaded" && !view.workspace.fromCache,
);

/** Lets a reload that waits a moment run. */
const afterReload = Effect.gen(function* () {
  yield* TestClock.adjust(Duration.max(docsReloadDelay, spacesReloadDelay));
  for (let turn = 0; turn < 20; turn += 1) yield* settle;
});

describe("Arranging docs and folders", () => {
  it.effect("sends the neighbour, never a key, and keeps the key the server made", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const first = setup.docRoutes.addDoc(setup.engine, ada, "First");
      const second = setup.docRoutes.addDoc(setup.engine, ada, "Second");
      first.position = "a0";
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const cache = yield* Cache;
          yield* loadedDocs;
          const folder = yield* docs.createFolder(ada.id, setup.engine, "Hiring");
          assert.strictEqual(folder.status, "done");
          if (folder.status !== "done") return;
          const after = { kind: "doc", id: first.id } as const;
          const arranged = yield* docs.arrangeDoc(ada.id, setup.engine, second.id, after);
          assert.strictEqual(arranged.status, "done");
          yield* docs.arrangeFolder(ada.id, setup.engine, folder.value.id, null);
          assert.deepStrictEqual(sent(setup, "PUT", docPositionPath(setup.engine, second.id)), [
            { after },
          ]);
          assert.deepStrictEqual(
            sent(setup, "PUT", docFolderPositionPath(setup.engine, folder.value.id)),
            [{ after: null }],
          );
          const shown = (yield* docs.view).workspace;
          assert.strictEqual(shown?.docs.find((doc) => doc.id === second.id)?.position, "a0V");
          assert.strictEqual(shown?.folders[0]?.position, "Zz");
          const cached = yield* cache.docList(ada.id, setup.engine);
          assert.strictEqual(cached?.docs.find((doc) => doc.id === second.id)?.position, "a0V");

          // Its details (the Share menu reads them) do not take the key off the list.
          yield* docs.getDocDetails(ada.id, setup.engine, second.id);
          const still = (yield* docs.view).workspace?.docs.find((doc) => doc.id === second.id);
          assert.strictEqual(still?.position, "a0V");
        }),
      );
    }),
  );

  it.effect("says the list changed, and reads it again, when the neighbour is gone", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const first = setup.docRoutes.addDoc(setup.engine, ada, "First");
      const second = setup.docRoutes.addDoc(setup.engine, ada, "Second");
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* loadedDocs;
          first.deleted = true;
          const before = reads(setup, workspaceDocsPath(setup.engine));
          assert.deepStrictEqual(
            yield* docs.arrangeDoc(ada.id, setup.engine, second.id, { kind: "doc", id: first.id }),
            { status: "error", message: docNotices.placeChanged },
          );
          yield* afterReload;
          assert.strictEqual(reads(setup, workspaceDocsPath(setup.engine)), before + 1);
          assert.deepStrictEqual(
            (yield* docs.view).workspace?.docs.map((doc) => doc.title),
            ["Second"],
          );
        }),
      );
    }),
  );

  it.effect("answers plainly while the server cannot be reached, and changes nothing", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const doc = setup.docRoutes.addDoc(setup.engine, ada, "First");
      doc.position = "a0";
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* loadedDocs;
          setup.world.server.mode = "down";
          assert.deepStrictEqual(yield* docs.arrangeDoc(ada.id, setup.engine, doc.id, null), {
            status: "error",
            message: docNotices.unreachable,
          });
          assert.strictEqual((yield* docs.view).workspace?.docs[0]?.position, "a0");
        }),
      );
    }),
  );
});

describe("A Space's folders and the list of Spaces", () => {
  it.effect("makes, renames, arranges and deletes a folder, in the list and the Space's home", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const spaceId = setup.research.id;
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const cache = yield* Cache;
          yield* spaces.openHome(ada.id, setup.engine, spaceId);
          const made = yield* spaces.createSpaceFolder(ada.id, setup.engine, spaceId, "  Notes ");
          assert.strictEqual(made.status, "done");
          if (made.status !== "done") return;
          const folderId = made.value.id;
          assert.deepStrictEqual(sent(setup, "POST", spaceFoldersPath(setup.engine, spaceId)), [
            { name: "Notes" },
          ]);
          const foldersNow = Effect.map(spaces.view, (view) => {
            const listed = view.workspace?.spaces.find((space) => space.id === spaceId)?.folders;
            const inHome = homeOf(view, spaceId)?.details?.folders;
            assert.deepStrictEqual(inHome, listed);
            return listed?.map(({ name, position }) => [name, position]);
          });
          assert.deepStrictEqual(yield* foldersNow, [["Notes", null]]);
          yield* spaces.renameSpaceFolder(ada.id, setup.engine, spaceId, folderId, "Interviews");
          yield* spaces.arrangeSpaceFolder(ada.id, setup.engine, spaceId, folderId, null);
          assert.deepStrictEqual(yield* foldersNow, [["Interviews", "Zz"]]);
          assert.deepStrictEqual(
            sent(setup, "PUT", spaceFolderPositionPath(setup.engine, spaceId, folderId)),
            [{ after: null }],
          );
          const cached = yield* cache.spaceList(ada.id, setup.engine);
          assert.strictEqual(cached?.spaces[0]?.folders?.[0]?.name, "Interviews");

          // A name that cannot be kept is refused before anything is asked.
          const before = setup.world.server.requests.length;
          assert.deepStrictEqual(
            yield* spaces.createSpaceFolder(ada.id, setup.engine, spaceId, "   "),
            { status: "error", message: docNotices.badFolderName },
          );
          assert.strictEqual(setup.world.server.requests.length, before);

          yield* spaces.deleteSpaceFolder(ada.id, setup.engine, spaceId, folderId);
          assert.strictEqual(
            sent(setup, "DELETE", spaceFolderPath(setup.engine, spaceId, folderId)).length,
            1,
          );
          assert.deepStrictEqual(yield* foldersNow, []);
          // Deleted by someone else meanwhile: said plainly, and the list is read again.
          const read = reads(setup, workspaceSpacesPath(setup.engine));
          assert.deepStrictEqual(
            yield* spaces.renameSpaceFolder(ada.id, setup.engine, spaceId, folderId, "Late"),
            { status: "error", message: docNotices.folderGone },
          );
          yield* afterReload;
          assert.isAbove(reads(setup, workspaceSpacesPath(setup.engine)), read);
        }),
      );
    }),
  );

  it.effect("puts a Space after another in the person's own list, in any role", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      setup.research.position = "a0";
      const board = setup.spaceRoutes.addSpace(setup.engine, grace, "Board", [[ada, "view"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const spaces = yield* Spaces;
          const answer = yield* spaces.arrangeSpace(
            ada.id,
            setup.engine,
            board.id,
            setup.research.id,
          );
          assert.deepStrictEqual(answer, { status: "done", value: null });
          assert.deepStrictEqual(sent(setup, "PUT", spacePositionPath(setup.engine, board.id)), [
            { after: setup.research.id },
          ]);
          const view = yield* spaces.view;
          assert.sameMembers(names(view), ["Board", "Research"]);
          assert.strictEqual(
            view.workspace?.spaces.find((space) => space.id === board.id)?.position,
            "a0V",
          );
          // The one it was to go after is not in the list any more.
          assert.deepStrictEqual(
            yield* spaces.arrangeSpace(ada.id, setup.engine, board.id, ada.id),
            { status: "error", message: docNotices.placeChanged },
          );
        }),
      );
    }),
  );

  it.effect("makes a doc in a folder, moves one into it, and out again", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const doc = setup.docRoutes.addDoc(setup.engine, ada, "Plan");
      const folderId = "72000000-0000-4000-8000-0000000000ff";
      const spaceId = setup.research.id;
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* loadedDocs;
          yield* docs.createSpaceDoc(ada.id, setup.engine, spaceId, "doc", folderId);
          const created = setup.world.server.requests.find(
            (request) => request.method === "POST" && request.path.endsWith("/docs"),
          );
          assert.include(created?.body ?? "", `"folderId":"${folderId}"`);
          yield* docs.moveDocToSpace(ada.id, setup.engine, doc.id, spaceId, folderId);
          assert.deepStrictEqual(sent(setup, "PUT", docSpacePlacePath(setup.engine, doc.id)), [
            { spaceId, folderId },
          ]);
          const placeNow = Effect.map(
            docs.view,
            (view) => view.workspace?.docs.find((each) => each.id === doc.id)?.spaceFolderId,
          );
          assert.strictEqual(yield* placeNow, folderId);
          yield* docs.setDocSpaceFolder(ada.id, setup.engine, doc.id, null);
          assert.deepStrictEqual(sent(setup, "PUT", docSpaceFolderPath(setup.engine, doc.id)), [
            { folderId: null },
          ]);
          assert.isNull(yield* placeNow);
          setup.docRoutes.goneFolderId = folderId;
          assert.deepStrictEqual(
            yield* docs.setDocSpaceFolder(ada.id, setup.engine, doc.id, folderId),
            { status: "error", message: docNotices.folderGone },
          );
        }),
      );
    }),
  );

  it.effect("leaves the order out of what an older server listed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const doc = setup.docRoutes.addDoc(setup.engine, ada, "Plan");
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          yield* loadedDocs;
          yield* docs.getDocDetails(ada.id, setup.engine, doc.id);
          const listed = (yield* docs.view).workspace?.docs[0];
          assert.isFalse(Object.hasOwn(listed ?? {}, "position"));
          const spaces = yield* waitForSpaces((view) => view.workspace?.status === "loaded");
          assert.isFalse(Object.hasOwn(spaces.workspace?.spaces[0] ?? {}, "folders"));
        }),
      );
    }),
  );
});

describe("The window's arranging calls", () => {
  it.effect("are checked before anything is asked", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const doc = setup.docRoutes.addDoc(setup.engine, ada, "Plan");
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* loadedDocs;
          const docHandlers = yield* makeDocsIpcHandlers;
          const handlers = yield* makeSpacesIpcHandlers;
          const place = { accountId: ada.id, workspaceId: setup.engine };
          const spaceId = setup.research.id;
          const notValid = { status: "error", message: notValidSentence } as const;
          const before = setup.world.server.requests.length;
          const bad = [
            docHandlers[IpcChannel.arrangeDoc]({ ...place, docId: doc.id }),
            docHandlers[IpcChannel.arrangeDoc]({
              ...place,
              docId: doc.id,
              after: { kind: "space", id: spaceId },
            }),
            docHandlers[IpcChannel.arrangeDoc]({
              ...place,
              docId: doc.id,
              after: { kind: "doc", id: "../x" },
            }),
            docHandlers[IpcChannel.arrangeDocFolder]({ ...place, folderId: "x", after: null }),
            docHandlers[IpcChannel.setDocSpaceFolder]({ ...place, docId: doc.id, folderId: "x" }),
            handlers[IpcChannel.arrangeSpace]({ ...place, spaceId, after: "x" }),
            handlers[IpcChannel.createSpaceFolder]({ ...place, spaceId, name: 3 }),
            handlers[IpcChannel.renameSpaceFolder]({
              ...place,
              spaceId,
              folderId: "..",
              name: "A",
            }),
            handlers[IpcChannel.deleteSpaceFolder]({ ...place, spaceId }),
            handlers[IpcChannel.arrangeSpaceFolder]({
              ...place,
              spaceId,
              folderId: "x",
              after: null,
            }),
          ];
          for (const call of bad) assert.deepStrictEqual(yield* call, notValid);
          assert.strictEqual(setup.world.server.requests.length, before);
          const arranged = yield* docHandlers[IpcChannel.arrangeDoc]({
            ...place,
            docId: doc.id,
            after: null,
          });
          assert.strictEqual(arranged.status === "done" && arranged.value.position, "Zz");
        }),
      );
    }),
  );
});
