import { assert, describe, it } from "@effect/vitest";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "@zeke/doc-format";
import { spaceDocsPath, workspaceDocsPath } from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { type AddedFile, addedFilesAtOnce, type AddFilesTo } from "../src/addedFilesIpc.ts";
import { IpcChannel } from "../src/ipc.ts";
import {
  AddedFiles,
  AddedFilesListener,
  AddedFilesShell,
} from "../src/main/addedFiles/AddedFiles.ts";
import { makeAddedFilesIpcHandlers } from "../src/main/addedFiles/addedFilesIpcHandlers.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { writeDocx } from "../src/main/docFiles/docDocx.ts";
import { DocMedia, DocMediaShell } from "../src/main/docs/DocMedia.ts";
import { docNotices } from "../src/main/docs/docNotices.ts";
import { Docs } from "../src/main/docs/Docs.ts";
import { WorkbookCalc } from "../src/main/docs/WorkbookCalc.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { ada, requestUrl, scheme, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import { barsPng, docOf, pictureId } from "./docFileFixtures.ts";
import { docUuid } from "./docsFakes.ts";
import { adaWorld, run, type Setup, waitForDocs } from "./spacesWorld.ts";
import { serverAddressOf } from "./workspacesFakes.ts";

/**
 * Files added to Spaces in the main process (`AddedFiles.ts`), real ones in
 * a folder, over the fake server and room: what is asked, in which order,
 * what the window hears, and what a failure leaves.
 */

const folders: Array<string> = [];
afterEach(() => {
  removeCacheFolders();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const filesWith = (contents: Readonly<Record<string, string | Uint8Array>>) => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-added-files-test-"));
  folders.push(folder);
  return Object.entries(contents).map(([name, content]) => {
    const filePath = path.join(folder, name);
    writeFileSync(filePath, content);
    return { path: filePath, name };
  });
};

const orderedWorld = () => {
  const setup = adaWorld();
  setup.docRoutes.ordered = true;
  return setup;
};

/** Runs `use` with the service over `setup`, the chooser answering `chosen`. */
const withAddedFiles = <A, E>(
  setup: Setup,
  use: (
    added: AddedFiles["Service"],
  ) => Effect.Effect<A, E, AddedFiles | Accounts | Docs | Workspaces>,
  chosen: ReadonlyArray<string> = [],
) =>
  run(setup, () => {
    const server = ServerApi.layer({
      serverAddress: serverAddressOf(),
      scheme,
      fetch: setup.world.server.fetch,
    });
    const shell = DocMediaShell.of({
      chooseImages: () => Effect.succeed([]),
      chooseImportFiles: () => Effect.succeed([]),
      chooseSavePath: () => Effect.undefined,
      markDownloaded: () => Effect.succeed(true),
    });
    const layer = AddedFiles.layer.pipe(
      Layer.provide([
        DocMedia.layer.pipe(
          Layer.provide([
            server,
            DocMediaPictures.layer.pipe(Layer.provide(server)),
            Layer.succeed(DocMediaShell, shell),
          ]),
        ),
        WorkbookCalc.layer(),
        Layer.succeed(AddedFilesListener, AddedFilesListener.of({ changed: () => Effect.void })),
        Layer.succeed(AddedFilesShell, AddedFilesShell.of({ chooseFiles: Effect.succeed(chosen) })),
      ]),
    );
    return Effect.gen(function* () {
      yield* waitForDocs(
        (view) => view.workspace?.status === "loaded" && !view.workspace.fromCache,
      );
      return yield* use(yield* AddedFiles);
    }).pipe(Effect.provide(layer));
  });

const filesOf = (added: AddedFiles["Service"]) => Effect.map(added.view, ({ files }) => files);

/** The files once none is on its way. */
const settled = (added: AddedFiles["Service"]) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 5_000; turn += 1) {
      const files = yield* filesOf(added);
      if (files.every(({ status }) => status !== "adding")) return files;
      yield* settle;
    }
    return yield* Effect.die("The files are still being added.");
  });

const personal = (setup: Setup, more: Partial<AddFilesTo> = {}): AddFilesTo => ({
  accountId: ada.id,
  workspaceId: setup.engine,
  place: { kind: "personal", folderId: null },
  after: null,
  ...more,
});

const decodeAsked = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      title: Schema.optionalKey(Schema.String),
      kind: Schema.optionalKey(Schema.String),
      folderId: Schema.optionalKey(Schema.String),
      seed: Schema.optionalKey(Schema.Struct({ snapshot: Schema.String })),
      after: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const asked = (setup: Setup, method: string, end: string) =>
  setup.world.server.requests
    .filter((request) => request.method === method && request.path.endsWith(end))
    .map(({ body }) => decodeAsked(body));

const outcomes = (files: ReadonlyArray<AddedFile>) =>
  files.map(({ fileName, status, why }) => [fileName, status, why]);

const typesIn = (update: Uint8Array) =>
  readProseMirrorDocFromYDoc(decodeYDocFromUpdate(update)).children.map((node) =>
    node.type.name === "docImage" ? String(node.attrs["imageId"]) : node.textContent,
  );

/** Everything the app sent to the rooms of docs. */
const updatesSent = (setup: Setup) =>
  setup.docRoom.sockets
    .flatMap(({ received }) => received)
    .flatMap((frame) =>
      typeof frame !== "string" && frame.kind === "Update" ? [frame.update] : [],
    );

/** Has `handle` see each request before the server's answer comes back. */
const between = (
  setup: Setup,
  handle: (method: string, route: string, answer: () => Promise<Response>) => Promise<Response>,
) => {
  const { answer } = setup.world.server;
  setup.world.server.answer = (input, init) =>
    handle(init?.method ?? "GET", requestUrl(input).pathname, () => answer(input, init));
};

const pictures = (count: number) =>
  docOf(
    { type: "paragraph", content: [{ type: "text", text: "Words" }] },
    ...Array.from({ length: count }, (_, at) => ({
      type: "docImage",
      attrs: { imageId: `p${at}` },
    })),
  );
const wordWith = (count: number) =>
  Effect.promise(() =>
    writeDocx(
      pictures(count),
      "",
      new Map(Array.from({ length: count }, (_, at) => [`p${at}`, barsPng(300 + at)])),
    ),
  );
const missing = (count: number) =>
  `Some things in the Word file could not be brought in: ${count} ${count === 1 ? "picture" : "pictures"}.`;

/** Loses the answer to each create, whose number `onLost` gets with what makes the doc after all. */
const losingCreates = (
  setup: Setup,
  onLost: (count: number, makeIt: () => Promise<Response>) => Promise<unknown>,
) => {
  let count = 0;
  const creates = () => count;
  between(setup, async (method, route, answer) => {
    if (route !== workspaceDocsPath(setup.engine) || method !== "POST") return answer();
    count += 1;
    if ((await onLost(count, answer)) === "answered") return answer();
    throw new TypeError("The connection was lost.");
  });
  return creates;
};
const inRoom = (setup: Setup, docId: string | null) =>
  typesIn(Y.encodeStateAsUpdate(setup.docRoom.ydocOf(docId ?? "")));

describe("Files added to Spaces", () => {
  it.live("makes each a document in the order dropped, and sends nothing of the file itself", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const files = filesWith({
        "notes.md": "# Offsite plan\n\nBring boots",
        "contract.pdf": "%PDF",
        "Hiring budget.csv": "Role,Cost\nDesign,120",
      });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), files);
          // Listed at once, before anything is read.
          assert.deepStrictEqual(outcomes(yield* filesOf(added)), [
            ["notes.md", "adding", null],
            ["contract.pdf", "not-added", "Spaces can't open contract.pdf yet."],
            ["Hiring budget.csv", "adding", null],
          ]);
          const [notes, , budget] = yield* settled(added);
          assert.deepStrictEqual(
            [notes!.title, notes!.status, budget!.title, budget!.kind, budget!.status],
            ["Offsite plan", "added", "Hiring budget", "sheets", "added"],
          );
          const created = asked(setup, "POST", workspaceDocsPath(setup.engine));
          assert.deepStrictEqual(
            created.map(({ title, kind, folderId }) => [title, kind, folderId]),
            [
              ["Offsite plan", "doc", undefined],
              ["Hiring budget", "sheets", undefined],
            ],
          );
          // The second goes right after the first; the first is on top already.
          assert.deepStrictEqual(asked(setup, "PUT", "/position"), [
            { after: { kind: "doc", id: notes!.docId } },
          ]);
          const { workspace } = yield* (yield* Docs).view;
          assert.isTrue(workspace?.docs.some((doc) => doc.id === budget!.docId));
          const sent = JSON.stringify(setup.world.server.requests);
          for (const secret of ["contract.pdf", "notes.md", path.dirname(files[0]!.path)]) {
            assert.notInclude(sent, secret);
          }
          assert.strictEqual(readFileSync(files[0]!.path, "utf8"), "# Offsite plan\n\nBring boots");
        }),
      );
    }),
  );

  it.live("puts them where they were dropped, whatever is on screen by then", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const beside = setup.docRoutes.addDoc(setup.engine, ada, "Beside");
      const other = setup.world.server.addWorkspace("Difference Engine", [[ada, "owner"]]);
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          const folderId = docUuid(7);
          yield* added.add(
            personal(setup, {
              place: { kind: "space", spaceId: setup.research.id, folderId },
              after: { kind: "doc", id: beside.id },
            }),
            filesWith({ "a.txt": "A" }),
          );
          // Another workspace comes on screen before the file is read.
          yield* (yield* Workspaces).select(ada.id, other);
          yield* settled(added);
          const [created] = asked(setup, "POST", spaceDocsPath(setup.engine, setup.research.id));
          assert.deepStrictEqual([created?.title, created?.folderId], ["a", folderId]);
          assert.lengthOf(asked(setup, "POST", workspaceDocsPath(setup.engine)), 0);
          assert.lengthOf(asked(setup, "POST", workspaceDocsPath(other)), 0);
          const { workspace } = yield* (yield* Docs).view;
          assert.deepStrictEqual([workspace?.workspaceId, workspace?.docs], [other, []]);
        }),
      );
    }),
  );

  it.live("says so when the server is not reached or refuses, and adds them on another try", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      setup.research.members.set(ada.id, "view");
      const inSpace = personal(setup, {
        place: { kind: "space", spaceId: setup.research.id, folderId: null },
      });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          setup.world.server.mode = "down";
          yield* added.add(personal(setup), filesWith({ "a.md": "A" }));
          yield* settled(added);
          setup.world.server.mode = "up";
          yield* added.add(inSpace, filesWith({ "b.md": "B" }));
          const failed = yield* settled(added);
          assert.deepStrictEqual(outcomes(failed), [
            ["a.md", "not-added", `a.md could not be added. Zeke could not reach the server.`],
            ["b.md", "not-added", `b.md could not be added. ${docNotices.spaceNotAllowed}`],
          ]);
          assert.isTrue(failed.every(({ canTryAgain }) => canTryAgain));

          setup.research.members.set(ada.id, "edit");
          yield* added.tryAgain(failed.map(({ id }) => id));
          const again = yield* settled(added);
          assert.deepStrictEqual(
            again.map(({ status, why }) => [status, why]),
            [
              ["added", null],
              ["added", null],
            ],
          );
          // Added once: a try again of what is in does nothing.
          const before = setup.docRoutes.docs.length;
          yield* added.tryAgain(again.map(({ id }) => id));
          yield* settled(added);
          assert.lengthOf(setup.docRoutes.docs, before);
          yield* added.dismiss([again[0]!.id]);
          assert.lengthOf(yield* filesOf(added), 1);
        }),
      );
    }),
  );

  it.live("tries again with the file as it is now, and only one that may do better", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const [file] = filesWith({ "late.md": "" });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), [
            file!,
            { path: "/nowhere/contract.pdf", name: "" },
            { path: "", name: "from a web page.md" },
          ]);
          const failed = yield* settled(added);
          assert.deepStrictEqual(
            failed.map(({ why, canTryAgain }) => [why, canTryAgain]),
            [
              ["late.md is empty.", true],
              ["contract.pdf is not there any more.", true],
              [
                "Zeke could not read from a web page.md. Save it on this computer first, then add it.",
                false,
              ],
            ],
          );
          writeFileSync(file!.path, "# Now it says something");
          yield* added.tryAgain(failed.map(({ id }) => id));
          const again = yield* settled(added);
          assert.deepStrictEqual(
            again.map(({ status }) => status),
            ["added", "not-added", "not-added"],
          );
        }),
      );
    }),
  );

  const pictured = docOf(
    { type: "paragraph", content: [{ type: "text", text: "Before" }] },
    { type: "docImage", attrs: { imageId: pictureId } },
    { type: "paragraph", content: [{ type: "text", text: "After" }] },
  );
  it.live("starts a doc with its words, then gives it its pictures as its own", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const word = yield* Effect.promise(() =>
        writeDocx(pictured, "Report", new Map([[pictureId, barsPng()]])),
      );
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), filesWith({ "report.docx": word }));
          const [file] = yield* settled(added);
          assert.deepStrictEqual([file!.status, file!.leftOut], ["added", null]);
          const [created] = asked(setup, "POST", workspaceDocsPath(setup.engine));
          const seed = Buffer.from(created?.seed?.snapshot ?? "", "base64");
          assert.deepStrictEqual(typesIn(seed), ["Before", "After"]);
          assert.deepStrictEqual(setup.docRoutes.uploads, [barsPng()]);
          const [imageId] = [...setup.docRoutes.images.keys()];
          const update = Y.mergeUpdates([seed, ...updatesSent(setup)]);
          assert.deepStrictEqual(typesIn(update), ["Before", imageId, "After"]);
        }),
      );
    }),
  );

  it.live("keeps the doc when its pictures can't come, and says how many are missing", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      setup.docRoutes.storageFull = true;
      const word = yield* Effect.promise(() =>
        writeDocx(pictured, "", new Map([[pictureId, barsPng()]])),
      );
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), filesWith({ "report.docx": word }));
          const [full] = yield* settled(added);
          setup.docRoutes.storageFull = false;
          setup.docRoom.unreadable = true;
          yield* added.add(personal(setup), filesWith({ "report.docx": word }));
          const [, refused] = yield* settled(added);
          for (const file of [full!, refused!]) {
            assert.strictEqual(file.status, "added");
            assert.isNotNull(file.docId);
            assert.strictEqual(
              file.leftOut,
              "Some things in the Word file could not be brought in: 1 picture.",
            );
          }
        }),
      );
    }),
  );

  it.live("never makes a second document when the answer to the first is lost", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const docsPath = workspaceDocsPath(setup.engine);
      let made = 0;
      let isDown = false;
      between(setup, async (method, route, answer) => {
        if (route === docsPath && isDown) throw new TypeError("fetch failed");
        const response = await answer();
        if (route !== docsPath || method !== "POST") return response;
        made += 1;
        // The first is found at once; the second only once the server is back.
        isDown = made === 2;
        throw new TypeError("The connection was lost.");
      });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          const before = setup.docRoutes.docs.length;
          yield* added.add(personal(setup), filesWith({ "a.md": "# Plan\n\nA", "b.md": "B" }));
          const [found, unknown] = yield* settled(added);
          assert.deepStrictEqual([found!.status, found!.why], ["added", null]);
          assert.strictEqual(found!.docId, setup.docRoutes.docs[before]?.id);
          assert.deepStrictEqual([unknown!.status, unknown!.canTryAgain], ["not-added", true]);
          assert.match(unknown!.why ?? "", /^b\.md may have been added: /);
          yield* added.tryAgain([unknown!.id]);
          assert.strictEqual((yield* settled(added))[1]?.status, "not-added");
          isDown = false;
          yield* added.tryAgain([unknown!.id]);
          assert.strictEqual((yield* settled(added))[1]?.status, "added");
          assert.deepStrictEqual([made, setup.docRoutes.docs.length - before], [2, 2]);
        }),
      );
    }),
  );

  it.live("gives a document found on another try its pictures, though the file is gone", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const docsPath = workspaceDocsPath(setup.engine);
      const files = filesWith({ "r.docx": yield* wordWith(2) });
      let isDown = false;
      between(setup, async (method, route, answer) => {
        if (route === docsPath && isDown) throw new TypeError("fetch failed");
        const response = await answer();
        if (route !== docsPath || method !== "POST") return response;
        isDown = true;
        throw new TypeError("The connection was lost.");
      });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), files);
          const [unknown] = yield* settled(added);
          rmSync(files[0]!.path);
          isDown = false;
          yield* added.tryAgain([unknown!.id]);
          const [file] = yield* settled(added);
          assert.deepStrictEqual([file!.status, file!.leftOut], ["added", null]);
          const [created, ...others] = asked(setup, "POST", docsPath);
          assert.lengthOf(others, 0);
          const seed = Buffer.from(created?.seed?.snapshot ?? "", "base64");
          assert.lengthOf(typesIn(Y.mergeUpdates([seed, ...updatesSent(setup)])), 3);
        }),
      );
    }),
  );

  it.live("takes no other document for the file's, whatever its title", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      losingCreates(setup, (count) => Promise.resolve(count === 1 ? "lost" : "answered"));
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), filesWith({ "Plan.md": "From the file" }));
          const [lost] = yield* settled(added);
          assert.deepStrictEqual([lost!.docId, lost!.canTryAgain], [null, true]);
          assert.match(lost!.why ?? "", /^Plan\.md may have been added: /);
          // The person starts one of the same name meanwhile.
          const own = setup.docRoutes.addDoc(setup.engine, ada, "Plan");
          yield* added.tryAgain([lost!.id]);
          const [file] = yield* settled(added);
          assert.strictEqual(file!.status, "added");
          assert.notStrictEqual(file!.docId, own.id);
          assert.deepStrictEqual(inRoom(setup, file!.docId), ["From the file"]);
        }),
      );
    }),
  );

  it.live("tells two files with one title apart", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      let isDown = false;
      losingCreates(setup, async (count, makeIt) => {
        await makeIt();
        isDown = count === 2;
      });
      const { answer } = setup.world.server;
      setup.world.server.answer = (input, init) =>
        isDown ? Promise.reject(new TypeError("fetch failed")) : answer(input, init);
      const [one] = filesWith({ "Plan.md": "First" });
      const [two] = filesWith({ "Plan.md": "Second" });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), [one!, two!]);
          const [first, second] = yield* settled(added);
          assert.deepStrictEqual(inRoom(setup, first!.docId), ["First"]);
          assert.strictEqual(second!.status, "not-added");
          // The first is forgotten, so nothing else says whose its document is.
          yield* added.dismiss([first!.id]);
          isDown = false;
          yield* added.tryAgain([second!.id]);
          const [found] = yield* settled(added);
          assert.deepStrictEqual(inRoom(setup, found!.docId), ["Second"]);
          assert.lengthOf(asked(setup, "POST", workspaceDocsPath(setup.engine)), 2);
        }),
      );
    }),
  );

  it.live("shows the pictures in the document of an earlier try, made late", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const late: Array<() => Promise<Response>> = [];
      losingCreates(setup, (count, makeIt) => {
        if (count === 1) late.push(makeIt);
        return count === 1 ? Promise.resolve() : late[0]!();
      });
      const files = filesWith({ "r.docx": yield* wordWith(2) });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), files);
          yield* added.tryAgain((yield* settled(added)).map(({ id }) => id));
          const [file] = yield* settled(added);
          assert.deepStrictEqual([file!.status, file!.leftOut], ["added", null]);
          assert.sameMembers(inRoom(setup, file!.docId), [
            "Words",
            ...setup.docRoutes.images.keys(),
          ]);
          assert.lengthOf([...setup.docRoutes.images.keys()], 2);
        }),
      );
    }),
  );

  it.live(
    "never says a file was not added once an answer was lost, and says what stops it now",
    () =>
      Effect.gen(function* () {
        const setup = orderedWorld();
        const files = filesWith({ "a.md": "A" });
        const creates = losingCreates(setup, () => Promise.resolve());
        yield* withAddedFiles(setup, (added) =>
          Effect.gen(function* () {
            yield* added.add(personal(setup), files);
            const [lost] = yield* settled(added);
            rmSync(files[0]!.path);
            yield* added.tryAgain([lost!.id]);
            const [gone] = yield* settled(added);
            assert.deepStrictEqual(
              [gone!.why, gone!.canTryAgain],
              ["a.md may have been added. a.md is not there any more.", true],
            );
            // Its room can't be asked whether it is the file's.
            writeFileSync(files[0]!.path, "A");
            setup.docRoutes.addDoc(setup.engine, ada, "a");
            setup.docRoom.refuses = true;
            yield* added.tryAgain([lost!.id]);
            assert.match((yield* settled(added))[0]!.why ?? "", /^a\.md may have been added: /);
            assert.strictEqual(creates(), 1);
          }),
        );
      }),
  );

  it.live("says what is missing from the start, and less with every few pictures", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const word = yield* wordWith(5);
      const waiting = Promise.withResolvers<void>();
      let uploads = 0;
      between(setup, async (method, route, answer) => {
        if (method === "POST" && route.endsWith("/images")) {
          uploads += 1;
          if (uploads === 1 || uploads === 4) await (uploads === 1 ? first : waiting).promise;
        }
        return answer();
      });
      const first = Promise.withResolvers<void>();
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          const until = (done: () => boolean) =>
            Effect.gen(function* () {
              for (let turn = 0; turn < 3_000 && !done(); turn += 1) yield* settle;
              return (yield* filesOf(added))[0]!;
            });
          yield* added.add(personal(setup), filesWith({ "r.docx": word }));
          // A quit now would leave the doc without any.
          const started = yield* until(() => uploads === 1);
          assert.deepStrictEqual([started.status, started.leftOut], ["adding", missing(5)]);
          assert.isNotNull(started.docId);
          first.resolve();
          const half = yield* until(() => uploads === 4);
          assert.strictEqual(half.leftOut, missing(2));
          waiting.resolve();
          const [done] = yield* settled(added);
          assert.deepStrictEqual([done!.status, done!.leftOut], ["added", null]);
          const [created] = asked(setup, "POST", workspaceDocsPath(setup.engine));
          const seed = Buffer.from(created?.seed?.snapshot ?? "", "base64");
          assert.lengthOf(updatesSent(setup), 2);
          assert.lengthOf(typesIn(Y.mergeUpdates([seed, ...updatesSent(setup)])), 6);
        }),
      );
    }),
  );

  it.live("keeps what it said when something unexpected goes wrong after the doc is made", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const word = yield* wordWith(1);
      between(setup, async (method, route, answer) => {
        if (method === "POST" && route.endsWith("/images")) {
          // An answer no one expects, all the way through.
          const response = await answer();
          Object.defineProperty(response, "status", {
            get: () => {
              throw new Error("Unexpected.");
            },
          });
          return response;
        }
        return answer();
      });
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), filesWith({ "r.docx": word }));
          const [file] = yield* settled(added);
          assert.deepStrictEqual([file!.status, file!.leftOut], ["added", missing(1)]);
        }),
      );
    }),
  );

  it.live("adds a file whose title is too long for a doc, under its own name", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const long = "Annual review of everything ".repeat(12).trim();
      const word = yield* Effect.promise(() =>
        writeDocx(docOf({ type: "paragraph" }), long, new Map()),
      );
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), filesWith({ "w.docx": word, "m.md": `# ${long}\n` }));
          const files = yield* settled(added);
          assert.deepStrictEqual(
            files.map(({ status, title }) => [status, title]),
            [
              ["added", "w"],
              ["added", "m"],
            ],
          );
        }),
      );
    }),
  );

  it.live("takes so many at once, and forgets everything of someone who signs out", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const many = Object.fromEntries(
        Array.from({ length: addedFilesAtOnce + 2 }, (_, at) => [`${at}.txt`, String(at)]),
      );
      yield* withAddedFiles(setup, (added) =>
        Effect.gen(function* () {
          yield* added.add(personal(setup), filesWith(many));
          const files = yield* settled(added);
          assert.lengthOf(
            files.filter(({ status }) => status === "added"),
            addedFilesAtOnce,
          );
          assert.strictEqual(files.at(-1)?.why, "Only 30 files can be added at once.");
          yield* (yield* Accounts).signOut(ada.id);
          for (let turn = 0; turn < 50; turn += 1) yield* settle;
          assert.lengthOf(yield* filesOf(added), 0);
        }),
      );
    }),
  );

  it.live("answers the window: files chosen, and nothing for a call that is not valid", () =>
    Effect.gen(function* () {
      const setup = orderedWorld();
      const [chosen] = filesWith({ "a.md": "A" });
      yield* withAddedFiles(
        setup,
        (added) =>
          Effect.gen(function* () {
            const handlers = yield* makeAddedFilesIpcHandlers;
            const to = personal(setup);
            for (const input of [
              null,
              { to, files: [{ path: 1, name: "a" }] },
              { to: { ...to, place: { kind: "space", spaceId: "x", folderId: null } }, files: [] },
              { to, files: Array.from({ length: 501 }, () => ({ path: "/a", name: "a" })) },
            ]) {
              yield* handlers[IpcChannel.addSpaceFiles](input);
            }
            assert.isFalse(yield* handlers[IpcChannel.chooseSpaceFiles]({ to: "here" }));
            assert.lengthOf(yield* filesOf(added), 0);
            assert.isTrue(yield* handlers[IpcChannel.chooseSpaceFiles]({ to }));
            const [file] = yield* settled(added);
            assert.strictEqual(file!.status, "added");
            // What the window gets names the file, never where it is.
            const view = yield* handlers[IpcChannel.getAddedFiles](undefined);
            assert.notInclude(JSON.stringify(view), path.dirname(chosen!.path));
            yield* handlers[IpcChannel.dismissAddedFiles]({ ids: [file!.id] });
            assert.lengthOf(yield* filesOf(added), 0);
          }),
        [chosen!.path],
      );
    }),
  );
});
