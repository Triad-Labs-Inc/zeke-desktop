import { assert, describe, it } from "@effect/vitest";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "@zeke/doc-format";
import { spaceDocsPath, workspaceDocsPath } from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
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
import { ada, scheme, settle } from "./accountsFakes.ts";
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
          const update = setup.docRoom.sockets
            .flatMap(({ received }) => received)
            .flatMap((frame) =>
              typeof frame !== "string" && frame.kind === "Update" ? [frame.update] : [],
            )
            .at(-1)!;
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
