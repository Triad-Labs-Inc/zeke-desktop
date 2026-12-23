import { assert, describe, it } from "@effect/vitest";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Effect, Layer } from "effect";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import {
  DocMedia,
  DocMediaShell,
  docImageSaveName,
  docMediaNotices,
  writeSavedImage,
} from "../src/main/docs/DocMedia.ts";
import { makeDocMediaIpcHandlers } from "../src/main/docs/docMediaIpc.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { notValidSentence } from "../src/main/docs/docsIpc.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  scheme,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { type DocRoutes, type FakeDoc, installDocRoutes } from "./docsFakes.ts";
import { pngOf } from "./emojiImages.ts";
import {
  makeWorkspacesWorld,
  serverAddressOf,
  waitForWorkspaces,
  workspacesLayer,
} from "./workspacesFakes.ts";

/**
 * A doc's images and link previews in the main process (`DocMedia.ts`)
 * and their IPC answers (`docMediaIpc.ts`), over the fake server and a
 * fake system shell (pickers, macOS's mark) on real folders: uploads with
 * the account's token as raw bytes, picking reads only what fits, saving
 * takes the bytes the window's pictures already read and marks the file
 * before it takes its name, and the window's input is checked before
 * anything is asked.
 */

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const makeFolder = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-doc-media-test-"));
  folders.push(folder);
  return folder;
};

interface FakeShell {
  /** The paths the open dialog hands back next. */
  picked: ReadonlyArray<string>;
  /** Whether each open asked for several. */
  readonly opens: Array<boolean>;
  /** The paths the import dialog hands back next. */
  pickedImports: ReadonlyArray<string>;
  /** Whether each import open asked for several. */
  readonly importOpens: Array<boolean>;
  /** The path the save dialog hands back next; `undefined` cancels. */
  savePath: string | undefined;
  readonly saves: Array<{ readonly name: string; readonly kind: string }>;
  /** Each file marked, with its bytes when it was marked. */
  readonly marked: Array<{ readonly path: string; readonly bytes: Array<number> }>;
  markWorks: boolean;
}

const makeShell = (): FakeShell => ({
  picked: [],
  opens: [],
  pickedImports: [],
  importOpens: [],
  savePath: undefined,
  saves: [],
  marked: [],
  markWorks: true,
});

const shellLayer = (shell: FakeShell) =>
  Layer.succeed(
    DocMediaShell,
    DocMediaShell.of({
      chooseImages: (multiple) =>
        Effect.sync(() => {
          shell.opens.push(multiple);
          return shell.picked;
        }),
      chooseImportFiles: (multiple) =>
        Effect.sync(() => {
          shell.importOpens.push(multiple);
          return shell.pickedImports;
        }),
      chooseSavePath: (name, kind) =>
        Effect.sync(() => {
          shell.saves.push({ name, kind });
          return shell.savePath;
        }),
      markDownloaded: (filePath) =>
        Effect.sync(() => {
          shell.marked.push({ path: filePath, bytes: Array.from(readFileSync(filePath)) });
          return shell.markWorks;
        }),
    }),
  );

interface Setup {
  readonly world: TestWorld;
  readonly routes: DocRoutes;
  readonly engine: string;
  readonly notes: FakeDoc;
  readonly shell: FakeShell;
}

/** Ada, signed in, owns the Analytical Engine with Grace, her doc "Notes" there. */
const adaWorld = (): Setup => {
  const world = makeWorld();
  const routes = installDocRoutes(world.server);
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
  return { world, routes, engine, notes, shell: makeShell() };
};

const run = <A, E>(
  setup: Setup,
  use: Effect.Effect<A, E, DocMedia | DocMediaPictures | Workspaces>,
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: setup.world.server.fetch,
  });
  return Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces((view) => view.accounts.every((list) => list.status !== "loading"));
    return yield* use;
  }).pipe(
    Effect.provide(
      DocMedia.layer.pipe(
        Layer.provide([server, shellLayer(setup.shell)]),
        Layer.provideMerge(DocMediaPictures.layer.pipe(Layer.provide(server))),
        Layer.provideMerge(workspacesLayer(setup.world, makeWorkspacesWorld())),
      ),
    ),
  );
};

const handlers = makeDocMediaIpcHandlers;

const call = (setup: Setup) => ({
  accountId: ada.id,
  workspaceId: setup.engine,
  docId: setup.notes.id,
});

const requestsTo = (setup: Setup, method: string, pathEnd: string) =>
  setup.world.server.requests.filter(
    (request) => request.method === method && request.path.endsWith(pathEnd),
  );

describe("Uploading a doc image", () => {
  it.effect("posts the raw bytes with the account's token and answers the image", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const image = pngOf(64, 48);
      const answer = yield* run(
        setup,
        Effect.flatMap(handlers, (answers) =>
          answers[IpcChannel.uploadDocImage]({ ...call(setup), bytes: image }),
        ),
      );
      assert.strictEqual(answer.status, "done");
      if (answer.status !== "done") return;
      assert.deepStrictEqual(
        { width: answer.value.image.width, height: answer.value.image.height },
        { width: 64, height: 48 },
      );
      const [upload] = requestsTo(setup, "POST", `/docs/${setup.notes.id}/images`);
      assert.strictEqual(upload?.headers["content-type"], "application/octet-stream");
      assert.match(upload?.headers["authorization"] ?? "", /^Bearer /);
      assert.deepStrictEqual(Array.from(setup.routes.uploads[0] ?? []), Array.from(image));
    }),
  );

  it.effect("keeps a deck's stored format as it is: a deck's layout holds pictures already", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.notes.kind = "slides";
      const answer = yield* run(
        setup,
        Effect.flatMap(handlers, (answers) =>
          answers[IpcChannel.uploadDocImage]({ ...call(setup), bytes: pngOf(64, 48) }),
        ),
      );
      assert.strictEqual(answer.status, "done");
      if (answer.status !== "done") return;
      assert.strictEqual(answer.value.formatVersion, 1);
      assert.strictEqual(setup.notes.formatVersion, 1);
    }),
  );

  it.effect(
    "refuses what is not an image before asking, and says the server's refusals calmly",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const answers = yield* run(
          setup,
          Effect.gen(function* () {
            const media = yield* DocMedia;
            const { accountId, workspaceId, docId } = call(setup);
            const svg = yield* media.uploadImage(
              accountId,
              workspaceId,
              docId,
              new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
            );
            setup.routes.storageFull = true;
            const full = yield* media.uploadImage(accountId, workspaceId, docId, pngOf(8, 8));
            setup.routes.storageFull = false;
            setup.notes.access.set(grace.id, "view");
            const graces = setup.routes.addDoc(setup.engine, grace, "Grace's");
            graces.access.set(ada.id, "view");
            const viewer = yield* media.uploadImage(accountId, workspaceId, graces.id, pngOf(8, 8));
            return { svg, full, viewer };
          }),
        );
        assert.deepStrictEqual(answers.svg, {
          status: "error",
          message: docMediaNotices.notAnImage,
        });
        assert.deepStrictEqual(answers.full, {
          status: "error",
          message:
            "Analytical Engine has used its file storage. Delete old files or ask an admin to contact Zeke.",
        });
        assert.deepStrictEqual(answers.viewer, {
          status: "error",
          message: docMediaNotices.notAllowed,
        });
        // The SVG never left the machine.
        assert.strictEqual(setup.routes.uploads.length, 0);
      }),
  );

  it.effect("refuses a window's call that is not valid, asking nothing", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const answers = yield* run(
        setup,
        Effect.gen(function* () {
          const answer = yield* handlers;
          return [
            yield* answer[IpcChannel.uploadDocImage]({ ...call(setup), bytes: "not bytes" }),
            yield* answer[IpcChannel.uploadDocImage]({ ...call(setup), bytes: new Uint8Array() }),
            yield* answer[IpcChannel.uploadDocImage]({
              ...call(setup),
              bytes: new Uint8Array(docImageMaxBytes + 1),
            }),
            yield* answer[IpcChannel.uploadDocImage]({
              ...call(setup),
              docId: "not-a-uuid",
              bytes: pngOf(8, 8),
            }),
            yield* answer[IpcChannel.saveDocImage]({ ...call(setup), imageId: "../etc" }),
            yield* answer[IpcChannel.resolveDocLinkPreview]({ ...call(setup), url: "" }),
            yield* answer[IpcChannel.pickDocImages]({ multiple: "yes" }),
            yield* answer[IpcChannel.pickImportFiles]({ multiple: "yes" }),
          ];
        }),
      );
      for (const answer of answers) {
        assert.deepStrictEqual(answer, { status: "error", message: notValidSentence });
      }
      assert.strictEqual(
        setup.world.server.requests.filter((request) => request.path.includes("/docs/")).length,
        0,
      );
    }),
  );
});

describe("Picking doc images", () => {
  it.effect("reads only images that fit, one when asked for one, never a file too large", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const folder = makeFolder();
      const van = path.join(folder, "van.png");
      const notes = path.join(folder, "notes.txt");
      const huge = path.join(folder, "huge.png");
      writeFileSync(van, pngOf(64, 48));
      writeFileSync(notes, "Not an image");
      writeFileSync(huge, new Uint8Array(docImageMaxBytes + 1));
      setup.shell.picked = [van, notes, huge];
      const answers = yield* run(
        setup,
        Effect.gen(function* () {
          const answer = yield* handlers;
          const several = yield* answer[IpcChannel.pickDocImages]({});
          const one = yield* answer[IpcChannel.pickDocImages]({ multiple: false });
          setup.shell.picked = [huge, notes];
          const none = yield* answer[IpcChannel.pickDocImages]({});
          setup.shell.picked = [];
          const cancelled = yield* answer[IpcChannel.pickDocImages]({});
          return { several, one, none, cancelled };
        }),
      );
      assert.deepStrictEqual(setup.shell.opens, [true, false, true, true]);
      assert.strictEqual(answers.several.status, "done");
      if (answers.several.status === "done") {
        assert.deepStrictEqual(
          answers.several.value.images.map((image) => image.name),
          ["van.png"],
        );
        assert.deepStrictEqual(
          Array.from(answers.several.value.images[0]?.bytes ?? []),
          Array.from(pngOf(64, 48)),
        );
        assert.strictEqual(answers.several.value.notice, docMediaNotices.notAnImage);
      }
      assert.deepStrictEqual(
        answers.one.status === "done"
          ? {
              names: answers.one.value.images.map((image) => image.name),
              notice: answers.one.value.notice,
            }
          : null,
        { names: ["van.png"], notice: null },
      );
      assert.deepStrictEqual(answers.none, { status: "error", message: docMediaNotices.tooBig });
      assert.deepStrictEqual(answers.cancelled, {
        status: "done",
        value: { images: [], notice: null },
      });

      // Selecting more than 10 images keeps the first 10 and reports the cap.
      const eleven = Array.from({ length: 11 }, (_, index) => {
        const file = path.join(folder, `pic-${index}.png`);
        writeFileSync(file, pngOf(8, 8));
        return file;
      });
      setup.shell.picked = eleven;
      const capped = yield* run(
        setup,
        Effect.gen(function* () {
          const answer = yield* handlers;
          return yield* answer[IpcChannel.pickDocImages]({});
        }),
      );
      assert.strictEqual(capped.status, "done");
      if (capped.status === "done") {
        assert.strictEqual(capped.value.images.length, 10);
        assert.strictEqual(capped.value.notice, docMediaNotices.tooManyPicked);
      }
    }),
  );
});

describe("Picking import files", () => {
  it.effect(
    "reads supported .md/.html/.txt files and reports unsupported or oversized files without failing the batch",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const folder = makeFolder();
        const mdPath = path.join(folder, "Spec.md");
        const htmlPath = path.join(folder, "Notes.HTML");
        const txtPath = path.join(folder, "README.txt");
        const pdfPath = path.join(folder, "deck.pdf");
        const hugePath = path.join(folder, "huge.md");
        writeFileSync(mdPath, "# Product Spec\n\nHello world.");
        writeFileSync(htmlPath, "<h1>HTML Notes</h1><p>Body</p>");
        writeFileSync(txtPath, "Plain text line");
        writeFileSync(pdfPath, "%PDF-1.7");
        writeFileSync(hugePath, "a".repeat(docMaxEncodedBytes + 10));

        setup.shell.pickedImports = [mdPath, htmlPath, txtPath, pdfPath, hugePath];
        const answers = yield* run(
          setup,
          Effect.gen(function* () {
            const answer = yield* handlers;
            const batch = yield* answer[IpcChannel.pickImportFiles]({ multiple: true });
            setup.shell.pickedImports = [];
            const cancelled = yield* answer[IpcChannel.pickImportFiles]({});
            return { batch, cancelled };
          }),
        );

        assert.deepStrictEqual(setup.shell.importOpens, [true, true]);
        assert.strictEqual(answers.batch.status, "done");
        if (answers.batch.status === "done") {
          assert.deepStrictEqual(
            answers.batch.value.files.map((file) => ({
              name: file.name,
              extension: file.extension,
            })),
            [
              { name: "Spec.md", extension: ".md" },
              { name: "Notes.HTML", extension: ".html" },
              { name: "README.txt", extension: ".txt" },
            ],
          );
          assert.strictEqual(
            answers.batch.value.files[0]?.content,
            "# Product Spec\n\nHello world.",
          );
          assert.deepStrictEqual(
            answers.batch.value.errors.map((err) => err.name),
            ["deck.pdf", "huge.md"],
          );
        }
        assert.deepStrictEqual(answers.cancelled, {
          status: "done",
          value: { files: [], errors: [] },
        });
      }),
  );
});

describe("Saving a doc image", () => {
  it.effect(
    "fetches the bytes with the account's token, offers a safe name, and marks the file before it is named",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const folder = makeFolder();
        const bytes = pngOf(64, 48);
        setup.routes.images.set("40000000-0000-4000-8000-000000000001", {
          docId: setup.notes.id,
          bytes,
          type: "image/png",
        });
        const target = path.join(folder, "bay.png");
        writeFileSync(target, "an older file the dialog asked to replace");
        setup.shell.savePath = target;
        const answer = yield* run(
          setup,
          Effect.flatMap(handlers, (answers) =>
            answers[IpcChannel.saveDocImage]({
              ...call(setup),
              imageId: "40000000-0000-4000-8000-000000000001",
              suggestedName: "../Bay 4.jpeg",
            }),
          ),
        );
        assert.deepStrictEqual(answer, { status: "done", value: "saved" });
        assert.deepStrictEqual(setup.shell.saves, [{ name: "Bay 4.png", kind: "png" }]);
        assert.deepStrictEqual(Array.from(readFileSync(target)), Array.from(bytes));
        // Marked under its hidden name, whole, before it took the chosen one.
        assert.strictEqual(setup.shell.marked.length, 1);
        assert.match(path.basename(setup.shell.marked[0]?.path ?? ""), /^\.zeke-download-/);
        assert.deepStrictEqual(setup.shell.marked[0]?.bytes, Array.from(bytes));
        assert.deepStrictEqual(readdirSync(folder), ["bay.png"]);
        const [read] = requestsTo(
          setup,
          "GET",
          `/docs/${setup.notes.id}/images/40000000-0000-4000-8000-000000000001`,
        );
        assert.match(read?.headers["authorization"] ?? "", /^Bearer /);
      }),
  );

  it.effect(
    "leaves nothing behind when the mark fails, and nothing when the dialog is cancelled",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const folder = makeFolder();
        setup.routes.images.set("40000000-0000-4000-8000-000000000002", {
          docId: setup.notes.id,
          bytes: pngOf(16, 16),
          type: "image/png",
        });
        const answers = yield* run(
          setup,
          Effect.gen(function* () {
            const media = yield* DocMedia;
            const { accountId, workspaceId, docId } = call(setup);
            const imageId = "40000000-0000-4000-8000-000000000002";
            const cancelled = yield* media.saveImage(
              accountId,
              workspaceId,
              docId,
              imageId,
              undefined,
            );
            setup.shell.savePath = path.join(folder, "image.png");
            setup.shell.markWorks = false;
            const unmarked = yield* media.saveImage(
              accountId,
              workspaceId,
              docId,
              imageId,
              undefined,
            );
            const gone = yield* media.saveImage(
              accountId,
              workspaceId,
              docId,
              "40000000-0000-4000-8000-0000000000ff",
              undefined,
            );
            return { cancelled, unmarked, gone };
          }),
        );
        assert.deepStrictEqual(answers.cancelled, { status: "done", value: "canceled" });
        assert.deepStrictEqual(answers.unmarked, {
          status: "error",
          message: docMediaNotices.notSaved,
        });
        assert.deepStrictEqual(answers.gone, {
          status: "error",
          message: docMediaNotices.imageGone,
        });
        assert.deepStrictEqual(readdirSync(folder), []);
        assert.deepStrictEqual(setup.shell.saves, [
          { name: "image.png", kind: "png" },
          { name: "image.png", kind: "png" },
        ]);
      }),
  );

  it.effect("refuses to save bytes that are not the image they say", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.routes.images.set("40000000-0000-4000-8000-000000000003", {
        docId: setup.notes.id,
        bytes: new TextEncoder().encode("<html>not a picture</html>"),
        type: "image/png",
      });
      const answer = yield* run(
        setup,
        Effect.flatMap(handlers, (answers) =>
          answers[IpcChannel.saveDocImage]({
            ...call(setup),
            imageId: "40000000-0000-4000-8000-000000000003",
          }),
        ),
      );
      // The window's picture memory keeps none for them, as it would show none.
      assert.deepStrictEqual(answer, { status: "error", message: docMediaNotices.imageGone });
      assert.deepStrictEqual(setup.shell.saves, []);
    }),
  );

  it.effect("saves the bytes the window's picture already read, reading the image once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const folder = makeFolder();
      const imageId = "40000000-0000-4000-8000-000000000004";
      const bytes = pngOf(32, 32);
      setup.routes.images.set(imageId, { docId: setup.notes.id, bytes, type: "image/png" });
      setup.shell.savePath = path.join(folder, "image.png");
      const answers = yield* run(
        setup,
        Effect.gen(function* () {
          const pictures = yield* DocMediaPictures;
          const media = yield* DocMedia;
          const { accountId, workspaceId, docId } = call(setup);
          const shown = yield* pictures.serveImage({ accountId, workspaceId, docId, imageId });
          const saved = yield* media.saveImage(accountId, workspaceId, docId, imageId, undefined);
          return { shown: shown.status, saved };
        }),
      );
      assert.strictEqual(answers.shown, "ok");
      assert.deepStrictEqual(answers.saved, { status: "done", value: "saved" });
      assert.deepStrictEqual(
        Array.from(readFileSync(path.join(folder, "image.png"))),
        Array.from(bytes),
      );
      assert.strictEqual(
        requestsTo(setup, "GET", `/docs/${setup.notes.id}/images/${imageId}`).length,
        1,
      );
    }),
  );
});

/** A ready page the fake server lists, with an image. */
const page = (pageId: string, url: string) => ({
  pageId,
  url,
  state: "ready" as const,
  title: "Kestrel Freight",
  hasImage: true,
  hasIcon: false,
});

describe("A doc's link previews", () => {
  it.effect("lists the doc's previews for a viewer, and an empty list while previews are off", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const graces = setup.routes.addDoc(setup.engine, grace, "Grace's");
      graces.access.set(ada.id, "view");
      const listed = page("60000000-0000-4000-8000-000000000001", "https://kestrel.example.com/");
      setup.routes.previews.set(graces.id, [listed]);
      const answers = yield* run(
        setup,
        Effect.gen(function* () {
          const answer = yield* handlers;
          const request = { ...call(setup), docId: graces.id };
          const shown = yield* answer[IpcChannel.listDocLinkPreviews](request);
          const resolve = yield* answer[IpcChannel.resolveDocLinkPreview]({
            ...request,
            url: "https://kestrel.example.com/",
          });
          setup.routes.previewsOn = false;
          const off = yield* answer[IpcChannel.listDocLinkPreviews](request);
          return { shown, resolve, off };
        }),
      );
      assert.deepStrictEqual(answers.shown, { status: "done", value: [listed] });
      // A viewer never resolves.
      assert.deepStrictEqual(answers.resolve, {
        status: "error",
        message: docMediaNotices.notAllowed,
      });
      assert.deepStrictEqual(answers.off, { status: "done", value: [] });
    }),
  );

  it.effect("resolves an editor's link, and answers null while previews are off", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const url = "https://kestrel.example.com/freight";
      const resolvable = page("60000000-0000-4000-8000-000000000002", url);
      setup.routes.resolvable.set(url, resolvable);
      const answers = yield* run(
        setup,
        Effect.gen(function* () {
          const answer = yield* handlers;
          const resolved = yield* answer[IpcChannel.resolveDocLinkPreview]({ ...call(setup), url });
          const listed = yield* answer[IpcChannel.listDocLinkPreviews](call(setup));
          const unknown = yield* answer[IpcChannel.resolveDocLinkPreview]({
            ...call(setup),
            url: "https://nothing.example.com/",
          });
          setup.routes.previewsOn = false;
          const off = yield* answer[IpcChannel.resolveDocLinkPreview]({ ...call(setup), url });
          return { resolved, listed, unknown, off };
        }),
      );
      assert.deepStrictEqual(answers.resolved, {
        status: "done",
        value: { _tag: "DocLinkPreviewResolved", preview: resolvable, formatVersion: 2 },
      });
      assert.deepStrictEqual(answers.listed, { status: "done", value: [resolvable] });
      assert.deepStrictEqual(answers.unknown, { status: "done", value: null });
      assert.deepStrictEqual(answers.off, { status: "done", value: null });
      const [request] = requestsTo(setup, "POST", "/link-previews/resolve");
      assert.strictEqual(request?.body, JSON.stringify({ url }));
      assert.strictEqual(request?.headers["content-type"], "application/json");
    }),
  );
});

describe("A saved image's name", () => {
  it("takes the kind's extension and nothing of a path", () => {
    assert.strictEqual(docImageSaveName(undefined, "png"), "image.png");
    assert.strictEqual(docImageSaveName("", "jpeg"), "image.jpg");
    assert.strictEqual(docImageSaveName("Bay 4", "webp"), "Bay 4.webp");
    assert.strictEqual(docImageSaveName("../../etc/passwd.gif", "png"), "passwd.png");
    assert.strictEqual(docImageSaveName("van.svg", "gif"), "van.gif");
    assert.strictEqual(docImageSaveName("...", "png"), "image.png");
  });

  it("keeps a dot that is part of the name, replacing only an image extension", () => {
    assert.strictEqual(docImageSaveName("Q3 v1.2", "png"), "Q3 v1.2.png");
    assert.strictEqual(docImageSaveName("Q3 v1.2.JPEG", "png"), "Q3 v1.2.png");
    assert.strictEqual(docImageSaveName("report.final", "webp"), "report.final.webp");
  });

  it("writes nothing under the name when the mark fails", async () => {
    const folder = makeFolder();
    const target = path.join(folder, "bay.png");
    assert.isFalse(await writeSavedImage(target, pngOf(8, 8), () => Promise.resolve(false)));
    assert.deepStrictEqual(readdirSync(folder), []);
    assert.isTrue(await writeSavedImage(target, pngOf(8, 8), () => Promise.resolve(true)));
    assert.deepStrictEqual(readdirSync(folder), ["bay.png"]);
  });
});
