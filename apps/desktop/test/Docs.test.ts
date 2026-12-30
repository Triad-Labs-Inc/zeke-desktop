import { assert, describe, it } from "@effect/vitest";
import { addWhiteboardItems, readWhiteboardFromYDoc } from "@zeke/doc-format/whiteboardEditing";
import {
  Doc,
  type DocsView,
  DocsView as DocsViewSchema,
  workspaceDocsPath,
  workspacePublicDocLinkPath,
  workspacePublicDocLinksPath,
} from "@zeke/shared";
import { Effect, Fiber, Layer, Random, Schema } from "effect";
import { TestClock } from "effect/testing";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { IpcChannel } from "../src/ipc.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { type DocCommentsChange, Docs, DocsListener } from "../src/main/docs/Docs.ts";
import { docNotices } from "../src/main/docs/docNotices.ts";
import { makeDocsIpcHandlers, notValidSentence } from "../src/main/docs/docsIpc.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { DocSync, DocSyncListener } from "../src/main/docs/DocSync.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  requestUrl,
  makeWorld,
  scheme,
  sealForTest,
  settle,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld } from "./channelsFakes.ts";
import {
  type DocRoutes,
  docText,
  type FakeDoc,
  type FakeDocRoom,
  installDocRoutes,
  makeFakeDocRoom,
} from "./docsFakes.ts";
import { type LiveWorld, liveLayer, makeLiveWorld, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { installMessageRoutes, makeMessagesWorld } from "./messagesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * The docs list and its actions in the main process (`Docs.ts`), and their
 * IPC answers (`docsIpc.ts`), over the fake server, the fake rooms and a
 * real cache file: the list from the cache first, then the server; read
 * again on `DocsChanged`; every action applied to the list and the cache,
 * or answered with one calm sentence; and the window's input checked
 * before anything is asked.
 */

afterEach(removeCacheFolders);

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

interface Setup {
  readonly world: TestWorld;
  readonly liveWorld: LiveWorld;
  readonly routes: DocRoutes;
  readonly docRoom: FakeDocRoom;
  readonly engine: string;
  readonly notes: FakeDoc;
}

/** Ada, signed in, owns the Analytical Engine with Grace, her doc "Notes" there. */
const adaWorld = (cacheFolder = makeCacheFolder()): Setup => {
  const world = makeWorld({ cache: Cache.layer({ folder: cacheFolder }) });
  installMemberRoutes(world.server);
  const channelRoutes = installChannelRoutes(world.server);
  installMessageRoutes(world.server, channelRoutes);
  const liveWorld = makeLiveWorld(world);
  const routes = installDocRoutes(world.server);
  const docRoom = makeFakeDocRoom(world.server, routes);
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
  return { world, liveWorld, routes, docRoom, engine, notes };
};

/** Runs `use` once Ada's workspaces are listed and her docs view has settled. */
const run = <A, E>(
  setup: Setup,
  use: (
    views: Array<DocsView>,
    commentChanges: Array<DocCommentsChange>,
    agentRunChanges: Array<DocCommentsChange>,
  ) => Effect.Effect<A, E, Docs | DocSync | Cache | Workspaces>,
  done: (view: DocsView) => boolean = (view) =>
    view.workspace?.status === "loaded" && !view.workspace.fromCache,
) => {
  const views: Array<DocsView> = [];
  const commentChanges: Array<DocCommentsChange> = [];
  const agentRunChanges: Array<DocCommentsChange> = [];
  const docsListener = Layer.succeed(
    DocsListener,
    DocsListener.of({
      changed: (view) => Effect.sync(() => views.push(view)),
      commentsChanged: (change) => Effect.sync(() => commentChanges.push(change)),
      agentRunsChanged: (change) => Effect.sync(() => agentRunChanges.push(change)),
    }),
  );
  const docSyncListener = Layer.succeed(
    DocSyncListener,
    DocSyncListener.of({ event: () => Effect.void }),
  );
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: setup.world.server.fetch,
  });
  const docSync = DocSync.layer({ serverAddress: serverAddressOf() }).pipe(
    Layer.provide([
      server,
      setup.docRoom.layer,
      docSyncListener,
      DocMediaPictures.layer.pipe(Layer.provide(server)),
    ]),
  );
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    yield* waitForDocs(done);
    return yield* use(views, commentChanges, agentRunChanges);
  }).pipe(
    Effect.provide(
      Docs.layer.pipe(
        Layer.provide([server, docsListener]),
        Layer.provideMerge(docSync),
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

const waitForDocs = (done: (view: DocsView) => boolean) =>
  Effect.gen(function* () {
    const docs = yield* Docs;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* docs.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The docs view never got there"));
  });

/** A file of the desktop app's source, as text. */
const source = (file: string) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");

const titles = (view: DocsView) => view.workspace?.docs.map((doc) => doc.title) ?? [];

const listReads = (setup: Setup) =>
  setup.world.server.requests.filter(
    (request) => request.method === "GET" && request.path === workspaceDocsPath(setup.engine),
  ).length;

describe("Docs", () => {
  it.effect(
    "loads the selected workspace's docs, and shows them from the cache on the next start",
    () =>
      Effect.gen(function* () {
        const cacheFolder = makeCacheFolder();
        const setup = adaWorld(cacheFolder);
        const first = yield* run(setup, () => Effect.flatMap(Docs, (docs) => docs.view));
        assert.deepStrictEqual(titles(first), ["Notes"]);
        assert.strictEqual(first.workspace?.workspaceId, setup.engine);
        assert.isFalse(first.workspace?.fromCache);

        // The next start: the cached list shows while the server's is out,
        // then the server's (with a doc added meanwhile) replaces it.
        setup.routes.addDoc(setup.engine, ada, "Plan");
        const held = holdRequests(setup.world, workspaceDocsPath(setup.engine));
        yield* run(
          setup,
          () =>
            Effect.gen(function* () {
              const cached = yield* Effect.flatMap(Docs, (docs) => docs.view);
              assert.deepStrictEqual(titles(cached), ["Notes"]);
              assert.isTrue(cached.workspace?.reloading);
              held.release();
              const loaded = yield* waitForDocs((view) => view.workspace?.fromCache === false);
              assert.sameMembers(titles(loaded), ["Notes", "Plan"]);
            }),
          (view) => view.workspace?.fromCache === true,
        );
      }),
  );

  it.effect("reads the list again a moment after DocsChanged", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          yield* settle;
          const before = listReads(setup);
          setup.routes.addDoc(setup.engine, ada, "Plan");
          for (const socket of setup.liveWorld.room.openSockets(setup.engine)) {
            socket.notify({ _tag: "DocsChanged" });
          }
          yield* settle;
          assert.strictEqual(listReads(setup), before);
          yield* TestClock.adjust("500 millis");
          const view = yield* waitForDocs((latest) => titles(latest).includes("Plan"));
          assert.sameMembers(titles(view), ["Notes", "Plan"]);
          assert.strictEqual(listReads(setup), before + 1);
        }),
      );
    }),
  );

  it.effect("tells what follows it the docs the server listed, never the cached ones", () =>
    Effect.gen(function* () {
      const cacheFolder = makeCacheFolder();
      const setup = adaWorld(cacheFolder);
      const heard: Array<number> = [];
      const listen = Effect.flatMap(Docs, (docs) =>
        docs.follow(({ accountId, workspaceId, docIds }) =>
          Effect.sync(() => {
            assert.deepStrictEqual([accountId, workspaceId], [ada.id, setup.engine]);
            heard.push(docIds.size);
          }),
        ),
      );
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* listen;
          assert.strictEqual(heard.at(-1), 1);
          yield* (yield* Docs).deleteDoc(ada.id, setup.engine, setup.notes.id);
          assert.strictEqual(heard.at(-1), 0);
        }),
      );
      setup.routes.addDoc(setup.engine, ada, "Plan");
      const held = holdRequests(setup.world, workspaceDocsPath(setup.engine));
      heard.length = 0;
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            yield* listen;
            assert.deepStrictEqual(heard, []);
            held.release();
            yield* waitForDocs((view) => view.workspace?.fromCache === false);
            assert.include(heard, 1);
          }),
        (view) => view.workspace?.fromCache === true,
      );
    }),
  );

  it.effect("comments, replies, resolves and lists, refusing a viewer and a bad comment", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const pricing = setup.routes.addDoc(setup.engine, grace, "Pricing");
      pricing.access.set(ada.id, "view");
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const anchor = { start: "AQID", end: "AQIE" };
          const created = yield* docs.createComment(ada.id, setup.engine, setup.notes.id, {
            body: "  Is this final?  ",
            quote: "  Beta activation ",
            anchor,
            mentionedUserIds: [grace.id, grace.id],
          });
          if (created.status !== "done") throw new Error(created.message);
          assert.strictEqual(created.value.body, "Is this final?");
          assert.strictEqual(created.value.quote, "Beta activation");
          assert.deepStrictEqual(created.value.mentionedUserIds, [grace.id]);
          // The room gets the anchor to mark the text; the app sends no edit.
          assert.deepStrictEqual(setup.routes.commentAnchors.get(created.value.id), anchor);

          const requests = setup.world.server.requests.length;
          assert.deepStrictEqual(
            yield* docs.createComment(ada.id, setup.engine, setup.notes.id, {
              body: "   ",
              quote: "",
            }),
            { status: "error", message: docNotices.badComment },
          );
          assert.strictEqual(setup.world.server.requests.length, requests);

          const reply = yield* docs.replyToComment(
            ada.id,
            setup.engine,
            setup.notes.id,
            created.value.id,
            { body: "Yes" },
          );
          assert.strictEqual(reply.status === "done" && reply.value.body, "Yes");
          const resolved = yield* docs.setCommentResolved(
            ada.id,
            setup.engine,
            setup.notes.id,
            created.value.id,
            true,
          );
          assert.isTrue(resolved.status === "done" && resolved.value.resolvedAt !== null);

          const listed = yield* docs.listComments(ada.id, setup.engine, setup.notes.id);
          if (listed.status !== "done") throw new Error(listed.message);
          assert.deepStrictEqual(
            listed.value.comments.map((comment) => [comment.body, comment.replies.length]),
            [["Is this final?", 1]],
          );

          assert.deepStrictEqual(
            yield* docs.replyToComment(
              ada.id,
              setup.engine,
              setup.notes.id,
              "40000000-0000-4000-8000-000000000999",
              { body: "Hello" },
            ),
            { status: "error", message: docNotices.commentGone },
          );
          assert.deepStrictEqual(yield* docs.listComments(ada.id, setup.engine, pricing.id), {
            status: "error",
            message: docNotices.notAllowed,
          });

          const handlers = yield* makeDocsIpcHandlers;
          const encoded = yield* handlers[IpcChannel.listDocComments]({
            accountId: ada.id,
            workspaceId: setup.engine,
            docId: setup.notes.id,
          });
          assert.strictEqual(
            encoded.status === "done" && typeof encoded.value.comments[0]?.createdAt,
            "string",
          );
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.createDocComment]({
              accountId: ada.id,
              workspaceId: setup.engine,
              docId: setup.notes.id,
              input: {
                body: "Hi",
                quote: "",
                anchor: { start: "not base64!", end: "" },
                mentionedUserIds: [],
              },
            }),
            { status: "error", message: notValidSentence },
          );

          // A long selection keeps the first 500 characters of its quote.
          const long = yield* docs.createComment(ada.id, setup.engine, setup.notes.id, {
            body: "About all of this",
            quote: "x".repeat(600),
          });
          if (long.status !== "done") throw new Error(long.message);
          assert.strictEqual(long.value.quote, "x".repeat(500));
        }),
      );
    }),
  );

  it.effect("comments on an image as a whole: its block id, no anchor, kept on the comment", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeDocsIpcHandlers;
          const doc = { accountId: ada.id, workspaceId: setup.engine, docId: setup.notes.id };
          const made = yield* handlers[IpcChannel.createDocComment]({
            ...doc,
            input: {
              body: "North side?",
              quote: "Bay 4",
              anchor: null,
              targetBlockId: "img-1",
              mentionedUserIds: [],
            },
          });
          if (made.status !== "done") throw new Error(made.message);
          assert.strictEqual(made.value.targetBlockId, "img-1");
          assert.strictEqual(made.value.quote, "Bay 4");
          const posts = () =>
            setup.world.server.requests.filter(
              (request) =>
                request.method === "POST" &&
                request.path.endsWith(`/docs/${setup.notes.id}/comments`),
            );
          // A block's comment carries no anchor for the room to mark.
          assert.deepStrictEqual(JSON.parse(posts()[0]?.body ?? "{}"), {
            body: "North side?",
            quote: "Bay 4",
            targetBlockId: "img-1",
            mentionedUserIds: [],
          });
          assert.strictEqual(setup.routes.commentAnchors.get(made.value.id), null);

          for (const input of [
            // Text and a block, never both.
            { anchor: { start: "AQID", end: "AQIE" }, targetBlockId: "img-1" },
            { anchor: null, targetBlockId: "img 1/.." },
          ]) {
            assert.deepStrictEqual(
              yield* handlers[IpcChannel.createDocComment]({
                ...doc,
                input: { body: "Hi", quote: "", mentionedUserIds: [], ...input },
              }),
              { status: "error", message: notValidSentence },
            );
          }
          assert.strictEqual(posts().length, 1);

          // A comment on text still sends its anchor, and no block.
          yield* handlers[IpcChannel.createDocComment]({
            ...doc,
            input: {
              body: "On text",
              quote: "Beta",
              anchor: { start: "AQID", end: "AQIE" },
              targetBlockId: null,
              mentionedUserIds: [],
            },
          });
          assert.deepStrictEqual(JSON.parse(posts()[1]?.body ?? "{}"), {
            body: "On text",
            quote: "Beta",
            anchor: { start: "AQID", end: "AQIE" },
            mentionedUserIds: [],
          });

          // A deck's place (a slide, an object, a range of its text) passes
          // through to the room as it was sent.
          const slideAnchor = {
            kind: "slide",
            slideId: "slide-a",
            elementId: "el-text",
            range: { start: "AQID", end: "AQIE" },
          } as const;
          const onSlide = yield* handlers[IpcChannel.createDocComment]({
            ...doc,
            input: {
              body: "On a slide",
              quote: "Hello",
              anchor: slideAnchor,
              mentionedUserIds: [],
            },
          });
          if (onSlide.status !== "done") throw new Error(onSlide.message);
          assert.deepStrictEqual(JSON.parse(posts()[2]?.body ?? "{}"), {
            body: "On a slide",
            quote: "Hello",
            anchor: slideAnchor,
            mentionedUserIds: [],
          });
          assert.deepStrictEqual(setup.routes.commentAnchors.get(onSlide.value.id), slideAnchor);
          // A range names the object it is in.
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.createDocComment]({
              ...doc,
              input: {
                body: "Hi",
                quote: "",
                anchor: {
                  kind: "slide",
                  slideId: "slide-a",
                  range: { start: "AQID", end: "AQIE" },
                },
                mentionedUserIds: [],
              },
            }),
            { status: "error", message: notValidSentence },
          );
          assert.strictEqual(posts().length, 3);
        }),
      );
    }),
  );

  it.effect("lists, reads and copies a doc's versions for an editor, never touching the doc", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const pricing = setup.routes.addDoc(setup.engine, grace, "Pricing");
      pricing.access.set(ada.id, "edit");
      const older = new Y.Doc();
      older.getText("t").insert(0, "First draft");
      const snapshot = Buffer.from(Y.encodeStateAsUpdate(older)).toString("base64");
      const version = (n: number) => ({
        id: `50000000-0000-4000-8000-00000000000${n}`,
        docId: pricing.id,
        versionNumber: n,
        title: `Pricing v${n}`,
        formatVersion: 1,
        createdAt: `2026-12-0${n}T10:00:00.000Z`,
        snapshot,
      });
      setup.routes.versions.push(version(2), version(1));
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const listed = yield* docs.listVersions(ada.id, setup.engine, pricing.id);
          if (listed.status !== "done") throw new Error(listed.message);
          assert.deepStrictEqual(
            listed.value.versions.map((each) => each.versionNumber),
            [2, 1],
          );

          const read = yield* docs.getVersion(ada.id, setup.engine, pricing.id, version(1).id);
          if (read.status !== "done") throw new Error(read.message);
          assert.strictEqual(read.value.snapshot, snapshot);
          assert.deepStrictEqual(
            yield* docs.getVersion(
              ada.id,
              setup.engine,
              pricing.id,
              "50000000-0000-4000-8000-000000000999",
            ),
            { status: "error", message: docNotices.versionGone },
          );

          const copied = yield* docs.copyVersion(ada.id, setup.engine, pricing.id, version(1).id);
          if (copied.status !== "done") throw new Error(copied.message);
          assert.strictEqual(copied.value.title, "Pricing v1 (copy)");
          assert.isTrue(copied.value.isOwner);
          // The new Private doc joins the list at once; the original stays as it was.
          assert.include(titles(yield* docs.view), "Pricing v1 (copy)");
          assert.strictEqual(pricing.title, "Pricing");
          assert.strictEqual(setup.routes.copiedFrom.get(copied.value.id), version(1).id);

          const handlers = yield* makeDocsIpcHandlers;
          const encodedList = yield* handlers[IpcChannel.listDocVersions]({
            accountId: ada.id,
            workspaceId: setup.engine,
            docId: pricing.id,
          });
          assert.strictEqual(
            encodedList.status === "done" && typeof encodedList.value.versions[0]?.createdAt,
            "string",
          );
          const encodedCopy = yield* handlers[IpcChannel.copyDocVersion]({
            accountId: ada.id,
            workspaceId: setup.engine,
            docId: pricing.id,
            versionId: version(2).id,
          });
          assert.strictEqual(
            encodedCopy.status === "done" && encodedCopy.value.title,
            "Pricing v2 (copy)",
          );
          const requests = setup.world.server.requests.length;
          for (const bad of [
            { accountId: ada.id, workspaceId: setup.engine, docId: pricing.id, versionId: "v1" },
            {
              accountId: ada.id,
              workspaceId: setup.engine,
              docId: "nope",
              versionId: version(1).id,
            },
          ]) {
            assert.deepStrictEqual(yield* handlers[IpcChannel.getDocVersion](bad), {
              status: "error",
              message: notValidSentence,
            });
            assert.deepStrictEqual(yield* handlers[IpcChannel.copyDocVersion](bad), {
              status: "error",
              message: notValidSentence,
            });
          }
          assert.strictEqual(setup.world.server.requests.length, requests);
          // A commenter or a viewer is refused each version call.
          for (const role of ["comment", "view"] as const) {
            pricing.access.set(ada.id, role);
            const notAllowed = { status: "error", message: docNotices.notAllowed } as const;
            assert.deepStrictEqual(
              yield* docs.listVersions(ada.id, setup.engine, pricing.id),
              notAllowed,
            );
            assert.deepStrictEqual(
              yield* docs.getVersion(ada.id, setup.engine, pricing.id, version(1).id),
              notAllowed,
            );
            assert.deepStrictEqual(
              yield* docs.copyVersion(ada.id, setup.engine, pricing.id, version(1).id),
              notAllowed,
            );
          }
          // Nothing here ever wrote to the doc the versions came from.
          assert.isFalse(
            setup.world.server.requests.some(
              (request) =>
                request.method !== "GET" &&
                request.path.includes(pricing.id) &&
                !request.path.endsWith("/copy"),
            ),
          );
        }),
      );
    }),
  );

  it.effect("passes DocCommentsChanged on to the window, naming the doc", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (_views, commentChanges) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          yield* settle;
          commentChanges.length = 0;
          for (const socket of setup.liveWorld.room.openSockets(setup.engine)) {
            socket.notify({ _tag: "DocCommentsChanged", docId: setup.notes.id });
          }
          yield* waitUntil("the comment notice passed on", () => commentChanges.length > 0);
          assert.deepStrictEqual(commentChanges, [
            { accountId: ada.id, workspaceId: setup.engine, docId: setup.notes.id },
          ]);
        }),
      );
    }),
  );

  it.effect("passes on that agents changed a doc, and that a notice of it may have been lost", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (_views, _commentChanges, agentRunChanges) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          yield* settle;
          // The socket caught up when it opened.
          assert.isTrue(agentRunChanges.some(({ docId }) => docId === null));
          agentRunChanges.length = 0;
          for (const socket of setup.liveWorld.room.openSockets(setup.engine)) {
            socket.notify({ _tag: "DocAgentRunsChanged", docId: setup.notes.id });
          }
          yield* waitUntil("the notice passed on", () => agentRunChanges.length > 0);
          assert.deepStrictEqual(agentRunChanges, [
            { accountId: ada.id, workspaceId: setup.engine, docId: setup.notes.id },
          ]);
        }),
      );
    }),
  );

  it.effect("makes every kind in Personal, each ready to open, and says so when offline", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeDocsIpcHandlers;
          const create = (request: { readonly kind?: string; readonly folderId?: string }) =>
            handlers[IpcChannel.createDoc]({
              accountId: ada.id,
              workspaceId: setup.engine,
              request,
            });
          const docs = yield* Docs;
          const folder = yield* docs.createFolder(ada.id, setup.engine, "Drafts");
          if (folder.status !== "done") throw new Error(folder.message);
          const asked = setup.world.server.requests.length;
          const made = [
            yield* create({}),
            yield* create({ kind: "slides", folderId: folder.value.id }),
            yield* create({ kind: "sheets" }),
            yield* create({ kind: "whiteboard" }),
          ].map((answer) => {
            if (answer.status !== "done") throw new Error(answer.message);
            const { title, kind, spaceId, folderId } = answer.value;
            return { title, kind, spaceId: spaceId ?? null, folderId };
          });
          assert.deepStrictEqual(made, [
            { title: "", kind: "doc", spaceId: null, folderId: null },
            { title: "Untitled deck", kind: "slides", spaceId: null, folderId: folder.value.id },
            { title: "Untitled sheet", kind: "sheets", spaceId: null, folderId: null },
            { title: "Untitled whiteboard", kind: "whiteboard", spaceId: null, folderId: null },
          ]);
          // Only a prose doc can start from nothing: the others' editors need their seed.
          const seeded = setup.world.server.requests
            .slice(asked)
            .filter((request) => request.method === "POST")
            .map((request) => (request.body ?? "").includes('"seed":{"snapshot":"'));
          assert.deepStrictEqual(seeded, [false, true, true, true]);

          const before = setup.world.server.requests.length;
          assert.deepStrictEqual(yield* create({ kind: "video" }), {
            status: "error",
            message: notValidSentence,
          });
          assert.strictEqual(setup.world.server.requests.length, before);
          setup.world.server.mode = "down";
          for (const kind of ["doc", "slides", "sheets", "whiteboard"]) {
            assert.deepStrictEqual(yield* create({ kind }), {
              status: "error",
              message: docNotices.unreachable,
            });
          }
        }),
      );
    }),
  );

  it.effect("creates, renames, moves, shares and deletes, keeping the list and the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const cache = yield* Cache;
          const created = yield* docs.createDoc(ada.id, setup.engine, { title: "  Plan  " });
          if (created.status !== "done") throw new Error(created.message);
          assert.strictEqual(created.value.title, "Plan");
          assert.deepStrictEqual(titles(yield* docs.view), ["Plan", "Notes"]);

          const renamed = yield* docs.renameDoc(ada.id, setup.engine, created.value.id, "Roadmap");
          assert.strictEqual(renamed.status, "done");
          const folder = yield* docs.createFolder(ada.id, setup.engine, "Drafts");
          if (folder.status !== "done") throw new Error(folder.message);
          const moved = yield* docs.moveDoc(
            ada.id,
            setup.engine,
            created.value.id,
            folder.value.id,
          );
          assert.strictEqual(moved.status === "done" && moved.value.folderId, folder.value.id);
          const shared = yield* docs.shareDoc(
            ada.id,
            setup.engine,
            created.value.id,
            { kind: "user", userId: grace.id },
            "comment",
          );
          assert.strictEqual(shared.status === "done" && shared.value.entries.length, 1);
          const view = yield* docs.view;
          const roadmap = view.workspace?.docs.find((doc) => doc.id === created.value.id);
          assert.strictEqual(roadmap?.title, "Roadmap");
          assert.isTrue(roadmap?.isShared);
          assert.strictEqual(roadmap?.folderId, folder.value.id);
          assert.deepStrictEqual(
            (yield* cache.docList(ada.id, setup.engine))?.docs.map((doc) => doc.title),
            ["Roadmap", "Notes"],
          );

          // The folder goes; its doc moves to the top level.
          const deletedFolder = yield* docs.deleteFolder(ada.id, setup.engine, folder.value.id);
          assert.strictEqual(deletedFolder.status, "done");
          const after = yield* docs.view;
          assert.strictEqual(after.workspace?.folders.length, 0);
          assert.isNull(after.workspace?.docs.find((doc) => doc.id === created.value.id)?.folderId);

          const deleted = yield* docs.deleteDoc(ada.id, setup.engine, created.value.id);
          assert.strictEqual(deleted.status, "done");
          assert.deepStrictEqual(titles(yield* docs.view), ["Notes"]);
        }),
      );
    }),
  );

  it.effect("turns a doc's public link on and off, keeping the list and the cache", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const cache = yield* Cache;
          const hasLink = (docsList: ReadonlyArray<Doc> | undefined) =>
            docsList?.find((doc) => doc.id === setup.notes.id)?.hasPublicLink;

          const on = yield* docs.setDocPublicLink(ada.id, setup.engine, setup.notes.id, true);
          if (on.status !== "done") throw new Error(on.message);
          assert.isTrue(on.value.hasPublicLink);
          assert.match(on.value.publicLink?.url ?? "", /^https:\/\/zeke\.test\/p\//);
          assert.isTrue(hasLink((yield* docs.view).workspace?.docs));
          assert.isTrue(hasLink((yield* cache.docList(ada.id, setup.engine))?.docs));
          const request = setup.world.server.requests.at(-1);
          assert.strictEqual(
            request?.path,
            `${workspaceDocsPath(setup.engine)}/${setup.notes.id}/public-link`,
          );
          assert.strictEqual(request?.body, JSON.stringify({ enabled: true }));

          const off = yield* docs.setDocPublicLink(ada.id, setup.engine, setup.notes.id, false);
          if (off.status !== "done") throw new Error(off.message);
          assert.isNull(off.value.publicLink);
          assert.isFalse(hasLink((yield* docs.view).workspace?.docs));
          assert.isFalse(hasLink((yield* cache.docList(ada.id, setup.engine))?.docs));
        }),
      );
    }),
  );

  it.effect(
    "an owner lists and turns off the workspace's public links, and turns them off for everyone",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        yield* run(setup, () =>
          Effect.gen(function* () {
            const docs = yield* Docs;
            const workspaces = yield* Workspaces;
            const engineOf = Effect.map(workspaces.view, (view) =>
              view.accounts
                .flatMap((list) => list.workspaces)
                .find((workspace) => workspace.id === setup.engine),
            );

            const on = yield* docs.setDocPublicLink(ada.id, setup.engine, setup.notes.id, true);
            assert.strictEqual(on.status, "done");
            const listed = yield* docs.listWorkspacePublicLinks(ada.id, setup.engine);
            if (listed.status !== "done") throw new Error(listed.message);
            assert.isTrue(listed.value.enabled);
            assert.deepStrictEqual(
              listed.value.links.map((link) => [link.docId, link.title, link.enabledByName]),
              [[setup.notes.id, "Notes", ada.name]],
            );

            const revoked = yield* docs.revokeWorkspacePublicLink(
              ada.id,
              setup.engine,
              setup.notes.id,
            );
            if (revoked.status !== "done") throw new Error(revoked.message);
            assert.deepStrictEqual(revoked.value.links, []);
            const request = setup.world.server.requests.at(-1);
            assert.strictEqual(request?.method, "DELETE");
            assert.strictEqual(
              request?.path,
              workspacePublicDocLinkPath(setup.engine, setup.notes.id),
            );
            assert.strictEqual(request?.headers["content-type"], "application/json");
            // The docs are read again: Notes' mark goes.
            yield* TestClock.adjust("1 second");
            yield* waitForDocs(
              (view) =>
                view.workspace?.docs.find((doc) => doc.id === setup.notes.id)?.hasPublicLink ===
                false,
            );

            // A link already off is one calm sentence, and reads the docs
            // again, so a stale mark in the list goes.
            const docsReads = () =>
              setup.world.server.requests.filter(
                (each) => each.method === "GET" && each.path === workspaceDocsPath(setup.engine),
              ).length;
            const readsBefore = docsReads();
            const again = yield* docs.revokeWorkspacePublicLink(
              ada.id,
              setup.engine,
              setup.notes.id,
            );
            assert.deepStrictEqual(again, { status: "error", message: docNotices.publicLinkGone });
            yield* TestClock.adjust("1 second");
            yield* waitUntil("the docs read again", () => docsReads() > readsBefore);

            yield* docs.setDocPublicLink(ada.id, setup.engine, setup.notes.id, true);
            const off = yield* docs.setWorkspacePublicLinks(ada.id, setup.engine, false);
            if (off.status !== "done") throw new Error(off.message);
            assert.isFalse(off.value.enabled);
            assert.deepStrictEqual(off.value.links, []);
            const patch = setup.world.server.requests.findLast(
              (each) => each.path === workspacePublicDocLinksPath(setup.engine),
            );
            assert.strictEqual(patch?.method, "PATCH");
            assert.strictEqual(patch?.body, JSON.stringify({ enabled: false }));
            // The workspaces were read again, so the Share menu follows the switch.
            assert.isFalse((yield* engineOf)?.publicDocLinksEnabled);

            const refused = yield* docs.setDocPublicLink(
              ada.id,
              setup.engine,
              setup.notes.id,
              true,
            );
            assert.deepStrictEqual(refused, {
              status: "error",
              message: docNotices.publicLinksOff,
            });

            const backOn = yield* docs.setWorkspacePublicLinks(ada.id, setup.engine, true);
            assert.strictEqual(backOn.status, "done");
            assert.isTrue((yield* engineOf)?.publicDocLinksEnabled);
          }),
        );
      }),
  );

  it.effect("refuses Settings › Docs to a member with the server's sentence", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          setup.world.server.workspaces
            .find((workspace) => workspace.id === setup.engine)
            ?.roles.set(ada.id, "member");
          const listed = yield* docs.listWorkspacePublicLinks(ada.id, setup.engine);
          assert.deepStrictEqual(listed, {
            status: "error",
            message: "Only owners and admins can do that.",
          });
          const handlers = yield* makeDocsIpcHandlers;
          const bad = yield* handlers[IpcChannel.setWorkspacePublicDocLinks]({
            accountId: ada.id,
            workspaceId: setup.engine,
            enabled: "no",
          });
          assert.deepStrictEqual(bad, { status: "error", message: notValidSentence });
        }),
      );
    }),
  );

  it.effect("a slow read started before a rename does not put the old title back", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const cache = yield* Cache;
          // The read's answer is made now, with the old title, and held.
          const answering = setup.world.server.answer;
          const release = Promise.withResolvers<void>();
          let held = 0;
          setup.world.server.answer = async (input, init) => {
            const isListRead =
              (init?.method ?? "GET") === "GET" &&
              requestUrl(input).pathname === workspaceDocsPath(setup.engine);
            if (!isListRead || held > 0) return answering(input, init);
            held += 1;
            const response = await answering(input, init);
            await release.promise;
            return response;
          };
          const refresh = yield* Effect.forkChild(docs.refresh(ada.id, setup.engine));
          yield* waitUntil("the read is out", () => held === 1);
          const renamed = yield* docs.renameDoc(ada.id, setup.engine, setup.notes.id, "Minutes");
          assert.strictEqual(renamed.status, "done");
          const before = listReads(setup);
          release.resolve();
          yield* Fiber.join(refresh);
          assert.deepStrictEqual(titles(yield* docs.view), ["Minutes"]);
          assert.isFalse((yield* docs.view).workspace?.reloading);
          assert.deepStrictEqual(
            (yield* cache.docList(ada.id, setup.engine))?.docs.map((doc) => doc.title),
            ["Minutes"],
          );
          // It reads the list again a moment later, for anything else that changed.
          yield* TestClock.adjust("500 millis");
          yield* waitUntil("read again", () => listReads(setup) > before);
          yield* waitForDocs((view) => view.workspace?.reloading === false);
          assert.deepStrictEqual(titles(yield* docs.view), ["Minutes"]);
        }),
      );
    }),
  );

  it.effect("deleting an open doc closes it and forgets its copies", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.docRoom.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(0, "Text"));
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const docSync = yield* DocSync;
          const cache = yield* Cache;
          const opened = yield* docSync.openDoc(ada.id, setup.engine, setup.notes.id);
          assert.strictEqual(opened.status, "opened");
          yield* waitUntil(
            "connected",
            () => setup.docRoom.openSockets(setup.notes.id).length === 1,
          );
          yield* docSync.saveNow;
          const deleted = yield* docs.deleteDoc(ada.id, setup.engine, setup.notes.id);
          assert.strictEqual(deleted.status, "done");
          yield* waitUntil("closed", () => setup.docRoom.openSockets(setup.notes.id).length === 0);
          assert.deepStrictEqual(yield* cache.cachedDoc(ada.id, setup.engine, setup.notes.id), {
            snapshot: undefined,
            unsent: [],
          });
          assert.strictEqual(docText(setup.docRoom.ydocOf(setup.notes.id)), "Text");
        }),
      );
    }),
  );

  it.effect("undoes an agent's change only once the room has the person's own last edits", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const undoneOver: Array<string> = [];
      setup.routes.onAgentUndo = (docId) => {
        undoneOver.push(docText(setup.docRoom.ydocOf(docId)));
      };
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const docSync = yield* DocSync;
          const opened = yield* docSync.openDoc(ada.id, setup.engine, setup.notes.id);
          if (opened.status !== "opened") throw new Error(opened.message);
          yield* waitUntil(
            "connected",
            () => setup.docRoom.openSockets(setup.notes.id).length === 1,
          );
          yield* settle;
          const window = new Y.Doc();
          const type = (text: string) => {
            const before = Y.encodeStateVector(window);
            window.getText("t").insert(window.getText("t").length, text);
            return docSync.applyLocalUpdate(
              opened.sessionId,
              Y.encodeStateAsUpdate(window, before),
            );
          };
          const undo = (wait: "50 millis" | "6 seconds") =>
            Effect.gen(function* () {
              const asked = yield* Effect.forkChild(
                docs.undoAgentRun(ada.id, setup.engine, setup.notes.id, crypto.randomUUID()),
              );
              yield* settle;
              yield* TestClock.adjust(wait);
              return yield* Fiber.join(asked);
            });
          yield* type("Mine");
          yield* undo("50 millis");
          assert.deepStrictEqual(undoneOver, ["Mine"]);

          // The room does not say it has the next one.
          setup.docRoom.noAcks = true;
          yield* type(" too");
          assert.deepStrictEqual(yield* undo("6 seconds"), {
            status: "error",
            message: docNotices.agentUndoWaits,
          });
          assert.deepStrictEqual(undoneOver, ["Mine"]);
        }),
      );
    }),
  );

  it.effect("undoes on a whiteboard only once the room has what the person drew last", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const board = setup.routes.addDoc(setup.engine, ada, "Ideas");
      board.kind = "whiteboard";
      const undoneOver: Array<ReadonlyArray<string>> = [];
      setup.routes.onAgentUndo = (docId) => {
        const { items } = readWhiteboardFromYDoc(setup.docRoom.ydocOf(docId));
        undoneOver.push(items.map(({ id }) => id));
      };
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const docSync = yield* DocSync;
          const opened = yield* docSync.openDoc(ada.id, setup.engine, board.id);
          if (opened.status !== "opened") throw new Error(opened.message);
          yield* waitUntil("connected", () => setup.docRoom.openSockets(board.id).length === 1);
          yield* settle;
          const drawing = new Y.Doc();
          addWhiteboardItems(drawing, [
            { id: "mine", type: "sticky", box: [0, 0, 100, 100], color: "yellow", text: "Mine" },
          ]);
          yield* docSync.applyLocalUpdate(opened.sessionId, Y.encodeStateAsUpdate(drawing));
          const asked = yield* Effect.forkChild(
            docs.undoAgentRun(ada.id, setup.engine, board.id, crypto.randomUUID()),
          );
          yield* settle;
          yield* TestClock.adjust("50 millis");
          yield* Fiber.join(asked);
          assert.deepStrictEqual(undoneOver, [["mine"]]);
        }),
      );
    }),
  );

  it.effect("answers a calm sentence for a refusal, and checks a title before asking", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const plan = setup.routes.addDoc(setup.engine, grace, "Plan");
      plan.access.set(ada.id, "view");
      yield* run(setup, () =>
        Effect.gen(function* () {
          const docs = yield* Docs;
          const requests = setup.world.server.requests.length;
          const tooLong = yield* docs.renameDoc(ada.id, setup.engine, plan.id, "x".repeat(201));
          assert.deepStrictEqual(tooLong, { status: "error", message: docNotices.badTitle });
          const emptyFolder = yield* docs.createFolder(ada.id, setup.engine, "   ");
          assert.deepStrictEqual(emptyFolder, {
            status: "error",
            message: docNotices.badFolderName,
          });
          assert.strictEqual(setup.world.server.requests.length, requests);

          const refused = yield* docs.renameDoc(ada.id, setup.engine, plan.id, "Mine now");
          assert.deepStrictEqual(refused, { status: "error", message: docNotices.notAllowed });
          const gone = yield* docs.getDocDetails(
            ada.id,
            setup.engine,
            "30000000-0000-4000-8000-000000009999",
          );
          assert.deepStrictEqual(gone, { status: "error", message: docNotices.docGone });
          setup.world.server.mode = "down";
          const offline = yield* docs.createDoc(ada.id, setup.engine, {});
          assert.deepStrictEqual(offline, { status: "error", message: docNotices.unreachable });
        }),
      );
    }),
  );
});

describe("Docs IPC handlers", () => {
  it.effect("answer with Schemas the window decodes, and open a doc with its snapshot", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.docRoom.edit(setup.notes.id, (ydoc) => ydoc.getText("t").insert(0, "Hi"));
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeDocsIpcHandlers;
          const view = yield* Schema.decodeEffect(DocsViewSchema)(
            yield* handlers[IpcChannel.getDocs](undefined),
          );
          assert.deepStrictEqual(titles(view), ["Notes"]);
          const created = yield* handlers[IpcChannel.createDoc]({
            accountId: ada.id,
            workspaceId: setup.engine,
            request: { title: "Plan" },
          });
          if (created.status !== "done") throw new Error(created.message);
          const doc = yield* Schema.decodeEffect(Doc)(created.value);
          assert.strictEqual(doc.title, "Plan");
          assert.isString(created.value.createdAt);

          const opened = yield* handlers[IpcChannel.openDoc]({
            accountId: ada.id,
            workspaceId: setup.engine,
            docId: setup.notes.id,
          });
          assert.strictEqual(opened.status, "opened");
          assert.instanceOf(opened.status === "opened" ? opened.snapshot : null, Uint8Array);
        }),
      );
    }),
  );

  it.effect("refuse what the window sends that is not valid, asking nothing of the server", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeDocsIpcHandlers;
          const takeDocUpdate = handlers[IpcChannel.sendDocUpdate];
          const requests = setup.world.server.requests.length;
          const refusal = { status: "error", message: notValidSentence } as const;
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.renameDoc]({
              accountId: ada.id,
              workspaceId: setup.engine,
              docId: "../../etc",
              title: "x",
            }),
            refusal,
          );
          assert.deepStrictEqual(yield* handlers[IpcChannel.deleteDoc](null), refusal);
          assert.deepStrictEqual(
            yield* handlers[IpcChannel.shareDoc]({
              accountId: ada.id,
              workspaceId: setup.engine,
              docId: setup.notes.id,
              target: { kind: "user", userId: grace.id },
              role: "owner",
            }),
            refusal,
          );
          assert.deepStrictEqual(yield* handlers[IpcChannel.openDoc]({ docId: 1 }), refusal);
          yield* handlers[IpcChannel.closeDoc]({ sessionId: "not-a-uuid" });
          // A doc edit that is not bytes, or for no session, does nothing.
          yield* takeDocUpdate({ sessionId: "x", update: "aGk=" });
          yield* takeDocUpdate({
            sessionId: "00000000-0000-4000-8000-000000000001",
            update: Y.encodeStateAsUpdate(new Y.Doc()),
          });
          yield* takeDocUpdate(undefined);
          assert.strictEqual(setup.world.server.requests.length, requests);
        }),
      );
    }),
  );

  it.effect("pass on the window's place on a board, and nothing that is not one", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.notes.kind = "whiteboard";
      yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeDocsIpcHandlers;
          const opened = yield* handlers[IpcChannel.openDoc]({
            accountId: ada.id,
            workspaceId: setup.engine,
            docId: setup.notes.id,
          });
          if (opened.status !== "opened") throw new Error(opened.message);
          const cursors = () =>
            (setup.docRoom.openSockets(setup.notes.id)[0]?.received ?? []).flatMap((frame) =>
              typeof frame !== "string" && frame.kind === "Cursor" ? [frame.board] : [],
            );
          yield* waitUntil(
            "the room's hello",
            () => (setup.docRoom.openSockets(setup.notes.id)[0]?.received.length ?? 0) > 0,
          );
          const board = {
            pointer: { x: 1, y: 2 },
            itemIds: ["a"],
            drag: null,
            stroke: { points: [0, 0, 4, 4], color: "ink", width: 5 },
          };
          const place = (value: unknown) =>
            handlers[IpcChannel.sendDocCursor]({
              sessionId: opened.sessionId,
              place: { kind: "board", board: value },
            });
          yield* place({ ...board, pointer: { x: Number.POSITIVE_INFINITY, y: 0 } });
          yield* place({ ...board, stroke: { ...board.stroke, points: [1] } });
          yield* place(board);
          yield* waitUntil("the place sent", () => cursors().length > 0);
          assert.deepStrictEqual(cursors(), [board]);
        }),
      );
    }),
  );

  it("take the window's edits by send, never sendSync, behind the same sender check", () => {
    const preload = source("src/preload/index.ts");
    assert.notInclude(preload, "sendSync");
    assert.match(preload, /ipcRenderer\.send\(IpcChannel\.sendDocUpdate/);
    const main = source("src/main/index.ts");
    assert.match(
      main,
      /ipcMain\.on\(channel, \(event, input: unknown\) => \{\s+if \(!isAppSender\(ipcSenderOf\(event\), appPageUrl\(\)\)\)/,
    );
    assert.match(main, /answerWindowSends\(\s*IpcChannel\.sendDocUpdate,/);
  });
});
