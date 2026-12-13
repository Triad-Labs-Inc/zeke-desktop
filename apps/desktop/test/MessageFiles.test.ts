import { assert, describe, it } from "@effect/vitest";
import {
  type MessageFilePlace,
  type MessageFilesView,
  messageFileUrl,
  messageMediaUrl,
  type WorkspacesView,
  slackPictureUrl,
} from "@zeke/shared";
import { docImageUrl } from "@zeke/shared/docImageRules";
import { docLinkPreviewPictureUrl } from "@zeke/shared/docLinkPreviewRules";
import { linkPreviewPictureUrl } from "@zeke/shared/linkPreviewPictures";
import { mediaSourceMaxSize } from "@zeke/shared/messageFileRules";
import { workspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { Effect, Exit, Fiber, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheFileName, previewsFolderName } from "../src/main/cache/cacheFiles.ts";
import { answerFileRequest } from "../src/main/messageFiles/fileProtocol.ts";
import { CustomEmoji } from "../src/main/customEmoji/CustomEmoji.ts";
import { fileRetryPause } from "../src/main/messageFiles/messageFileLists.ts";
import { exactBody } from "../src/main/messageFiles/fileStreams.ts";
import { fileStateOf } from "../src/renderer/lib/messageFiles.ts";
import {
  DownloadsFolder,
  MessageFiles,
  MessageFilesListener,
} from "../src/main/messageFiles/MessageFiles.ts";
import { makeMessageFilesIpcHandlers } from "../src/main/messageFiles/messageFilesIpc.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { noneLifetimeMillis, SlackPictures } from "../src/main/slackPictures/SlackPictures.ts";
import { LinkPreviewPictures } from "../src/main/linkPreviewPictures/LinkPreviewPictures.ts";
import { WorkspaceIconPictures } from "../src/main/workspaceIcons/WorkspaceIconPictures.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { IpcChannel } from "../src/ipc.ts";
import {
  ada,
  grace,
  json,
  makeWorld,
  requestUrl,
  scheme,
  sealForTest,
  settle,
  waitForView,
} from "./accountsFakes.ts";
import {
  installFileRoutes,
  makeFileFolder,
  patternBytes,
  pngBytes,
  removeFileFolders,
} from "./attachmentsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installDocRoutes } from "./docsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  type FakeMessage,
  installMessageRoutes,
  makeMessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * The files of saved messages (`messageFiles/`), with the fake server's
 * file routes (`attachmentsFakes.ts`, the real server's rules), a real
 * local cache in a temporary folder, a fake Downloads folder in another,
 * and no Electron: the pictures through the app's own scheme
 * (`fileProtocol.ts`), the previews kept beside the cache and when they
 * go, what the server no longer has, waiting for the connection,
 * downloads, and that no log line names a file, a path, an id or a token.
 */

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

/** The app page in a packaged app, as `index.ts` names it. */

/** A fake Downloads folder and Finder: a real temporary folder, and what was shown or marked. */
const makeDownloads = () => {
  const downloads = {
    folder: makeFileFolder(),
    shown: [] as Array<string>,
    marked: [] as Array<string>,
    /** Whether the mark can be set, as `xattr` failing says no. */
    canMark: true,
    /** When set, marking waits for it. */
    markGate: undefined as Promise<void> | undefined,
  };
  const layer = Layer.succeed(
    DownloadsFolder,
    DownloadsFolder.of({
      folder: Effect.sync(() => downloads.folder),
      showInFolder: (filePath) => Effect.sync(() => downloads.shown.push(filePath)),
      markDownloaded: (filePath) =>
        Effect.promise(() => downloads.markGate ?? Promise.resolve()).pipe(
          Effect.map(() => {
            if (downloads.canMark) downloads.marked.push(filePath);
            return downloads.canMark;
          }),
        ),
    }),
  );
  return Object.assign(downloads, { layer });
};

/** Collects every view the window would have been sent. */
const makeFilesListener = () => {
  const views: Array<MessageFilesView> = [];
  const layer = Layer.succeed(
    MessageFilesListener,
    MessageFilesListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/**
 * Ada, signed in here, owns the Analytical Engine with Grace; "general" is
 * on screen and holds Grace's message with a photo (a preview kept by the
 * server) and her message with a PDF.
 */
const adaWorld = (options: { previewsMaxBytes?: number; noCache?: boolean } = {}) => {
  const cacheFolder = makeCacheFolder();
  const world = makeWorld({
    cache:
      options.noCache === true
        ? Cache.disabled
        : Cache.layer({ folder: cacheFolder, previewsMaxBytes: options.previewsMaxBytes }),
  });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const files = installFileRoutes(world.server, routes, messageRoutes);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const photoMessage = messageRoutes.post(general, grace, "The engine at dawn");
  const photoBytes = pngBytes(4000);
  const previewBytes = pngBytes(700);
  const photo = files.sendFile(photoMessage, {
    name: "engine at dawn.png",
    bytes: photoBytes,
    preview: previewBytes,
    width: 1600,
    height: 1200,
  });
  const reportMessage = messageRoutes.post(general, grace, "The report");
  const reportBytes = patternBytes(3 * 1024 * 1024 + 17);
  const report = files.sendFile(reportMessage, { name: "report.pdf", bytes: reportBytes });
  const placeOf = (message: FakeMessage, fileId: string): MessageFilePlace => ({
    accountId: ada.id,
    workspaceId: engine,
    channelId: general.id,
    messageId: message.id,
    fileId,
  });
  return {
    world,
    cacheFolder,
    routes,
    messageRoutes,
    files,
    token,
    engine,
    general,
    photoMessage,
    photo,
    photoBytes,
    previewBytes,
    photoPlace: placeOf(photoMessage, photo.id),
    reportMessage,
    report,
    reportBytes,
    reportPlace: placeOf(reportMessage, report.id),
    placeOf,
    downloads: makeDownloads(),
    views: makeFilesListener(),
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** Every line logged, to check none names a file, a path, an id or a token. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

/**
 * The scheme also answers custom emoji (`CustomEmoji.serve`); none is on
 * screen in these tests, so every address of one is not found.
 */
const noCustomEmoji = Layer.succeed(
  CustomEmoji,
  CustomEmoji.of({
    view: Effect.succeed({ _tag: "CustomEmojiView", workspace: null, notice: null }),
    refresh: Effect.void,
    refreshQuietly: Effect.void,
    refreshImportQuietly: Effect.void,
    showSettings: () => Effect.void,
    add: () => Effect.void,
    remove: () => Effect.void,
    startImport: () => Effect.void,
    dismissFailure: () => Effect.void,
    serve: () => Effect.succeed({ status: "not-found" }),
  }),
);

const filesLayer = (setup: AdaWorld) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(undefined),
    scheme,
    fetch: setup.world.server.fetch,
  });
  return Layer.mergeAll(
    MessageFiles.layer.pipe(Layer.provide([server, setup.views.layer, setup.downloads.layer])),
    SlackPictures.layer.pipe(Layer.provide(server)),
    LinkPreviewPictures.layer.pipe(Layer.provide(server)),
    WorkspaceIconPictures.layer.pipe(Layer.provide(server)),
    DocMediaPictures.layer.pipe(Layer.provide(server)),
    noCustomEmoji,
  ).pipe(
    Layer.provideMerge(
      messagesLayer(
        setup.world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
      ),
    ),
  );
};

/** Runs `use` once start-up has settled and "general" shows its messages. */
const run = <A, E>(
  setup: AdaWorld,
  use: (
    files: MessageFiles["Service"],
  ) => Effect.Effect<
    A,
    E,
    | MessageFiles
    | SlackPictures
    | LinkPreviewPictures
    | WorkspaceIconPictures
    | DocMediaPictures
    | CustomEmoji
    | Messages
    | Accounts
    | Cache
    | Workspaces
  >,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages(
      (view) => view.channel?.status === "loaded" && (view.channel.messages.length ?? 0) >= 2,
    );
    return yield* use(yield* MessageFiles);
  }).pipe(Effect.provide([filesLayer(setup), captureLogs]));

/** The file requests of `method` whose path ends with `pathEnd`. */
const fileRequests = (setup: AdaWorld, method: string, pathEnd: string) =>
  setup.world.server.requests.filter(
    (request) =>
      request.method === method &&
      request.path.includes("/files/") &&
      request.path.endsWith(pathEnd),
  );

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 30; index += 1) yield* settle;
});

/** Waits, letting background work run, until `done` holds. */
const waitUntil = (done: () => boolean, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (done()) return true;
      yield* settle;
    }
    return yield* Effect.die(new Error(`Never happened: ${what}`));
  });

/** Waits until the files view satisfies `done`. */
const waitForFiles = (done: (view: MessageFilesView) => boolean) =>
  Effect.gen(function* () {
    const files = yield* MessageFiles;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const view = yield* files.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The files view never got there: ${JSON.stringify(yield* (yield* MessageFiles).view)}`,
      ),
    );
  });

/** A gate the fake server waits on before answering a matching file request. */
const gateOn = (setup: AdaWorld, method: string, pathEnd: string) => {
  const gate = Promise.withResolvers<void>();
  let reached = 0;
  setup.files.watchers.push(async (requestMethod, requestPath) => {
    if (requestMethod === method && requestPath.endsWith(pathEnd)) {
      reached += 1;
      await gate.promise;
    }
  });
  return { open: () => gate.resolve(), reached: () => reached };
};

/** The account's previews folder. */
const previewsFolderOf = (setup: AdaWorld) =>
  path.join(setup.cacheFolder, previewsFolderName(cacheFileName(ada.id)));

/** The preview files kept for the account, as `run/message/file.kind` paths. */
const keptPreviews = (setup: AdaWorld): ReadonlyArray<string> => {
  const root = previewsFolderOf(setup);
  // The sweep may delete a run's folder while this walks it: read again.
  for (let attempt = 0; ; attempt += 1) {
    if (!existsSync(root)) return [];
    try {
      return readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
    } catch (error) {
      if (attempt >= 5 || !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }
};

/** The bytes a scheme request answers, with its status and headers. */
const askScheme = (address: string, init: { method?: string; range?: string } = {}) =>
  Effect.gen(function* () {
    const response = yield* answerFileRequest({
      method: init.method ?? "GET",
      url: address,
      range: init.range ?? null,
    });
    const bytes = new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));
    return { status: response.status, headers: response.headers, bytes };
  });

const bytesOf = (answer: { readonly bytes: Uint8Array }) => Array.from(answer.bytes);

/** A rendition of Ada's file refused for its header, as the files view lists it. */
const refused = (fileId: string, rendition: "preview" | "image") => ({
  accountId: ada.id,
  fileId,
  rendition,
});

afterEach(() => {
  removeCacheFolders();
  removeFileFolders();
  logged.length = 0;
});

/** Checks that no log line names a file, an id, a path or the token. */
const assertQuietLogs = (setup: AdaWorld) => {
  const text = logged.join("\n");
  for (const secret of [
    setup.photo.name,
    setup.report.name,
    setup.photo.id,
    setup.report.id,
    setup.photoMessage.id,
    setup.token,
    setup.cacheFolder,
    setup.downloads.folder,
  ]) {
    assert.notInclude(text, secret);
  }
};

describe("Message pictures through the app's scheme", () => {
  it.effect("fetches a preview once, then serves it from the disk, also after a restart", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const address = messageFileUrl(setup.photoPlace, "preview");
      const [first, second] = yield* run(setup, () =>
        Effect.all([askScheme(address), askScheme(address)], {
          concurrency: 1,
        }),
      );
      assert.strictEqual(first.status, 200);
      assert.deepStrictEqual(bytesOf(first), Array.from(setup.previewBytes));
      assert.deepStrictEqual(bytesOf(second), Array.from(setup.previewBytes));
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 1);
      assert.deepStrictEqual(
        keptPreviews(setup).map((file) => path.basename(file)),
        [`${setup.photo.id}.png`],
      );
      // Only ids in the path, never the file's name.
      assert.notInclude(keptPreviews(setup)[0] ?? "", "dawn");

      // Zeke starts again: the preview is on the disk.
      const third = yield* run(setup, () => askScheme(address));
      assert.deepStrictEqual(bytesOf(third), Array.from(setup.previewBytes));
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 1);
      assertQuietLogs(setup);
    }),
  );

  it.effect("answers with the server's kind only, never sniffed, and nothing more", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      // An image named as a page, and a page named as an image.
      const disguised = setup.messageRoutes.post(setup.general, grace, "Disguised");
      const pageAsImage = setup.files.sendFile(disguised, {
        name: "photo.png",
        bytes: new TextEncoder().encode("<html><script>alert(1)</script></html>"),
      });
      const imageAsPage = setup.files.sendFile(disguised, {
        name: "page.html",
        bytes: pngBytes(900),
      });
      const [image, whole, page, pageWhole] = yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitForMessages((view) => (view.channel?.messages.length ?? 0) >= 3);
          return [
            yield* askScheme(messageFileUrl(setup.photoPlace, "image")),
            // No preview, and small: the tile shows the whole image.
            yield* askScheme(messageFileUrl(setup.placeOf(disguised, imageAsPage.id), "preview")),
            yield* askScheme(messageFileUrl(setup.placeOf(disguised, pageAsImage.id), "preview")),
            yield* askScheme(messageFileUrl(setup.placeOf(disguised, pageAsImage.id), "image")),
          ] as const;
        }),
      );
      assert.strictEqual(image.status, 200);
      assert.deepStrictEqual(bytesOf(image), Array.from(setup.photoBytes));
      assert.strictEqual(image.headers.get("content-type"), "image/png");
      assert.strictEqual(image.headers.get("x-content-type-options"), "nosniff");
      assert.strictEqual(image.headers.get("cache-control"), "no-store");
      assert.strictEqual(whole.headers.get("content-type"), "image/png");
      // A file of no image kind is never served to the page, and not even asked for.
      assert.strictEqual(page.status, 404);
      assert.strictEqual(pageWhole.status, 404);
      assert.strictEqual(fileRequests(setup, "GET", pageAsImage.id).length, 0);
      // Nothing the page reads holds the token or the server's address.
      for (const answer of [image, whole]) {
        const headers = JSON.stringify([...answer.headers.entries()]);
        assert.notInclude(headers, setup.token);
        assert.notInclude(headers, "localhost");
        assert.notInclude(new TextDecoder().decode(answer.bytes), setup.token);
      }
      // The whole image is never kept on the disk.
      assert.isFalse(keptPreviews(setup).some((file) => file.includes(setup.photo.id)));
    }),
  );

  it.effect("refuses other methods, bad addresses and files it does not show", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const good = messageFileUrl(setup.photoPlace, "preview");
      const answers = yield* run(setup, () =>
        Effect.all([
          askScheme(good, { method: "POST" }),
          askScheme(good.replace(setup.photo.id, "../../../etc/passwd")),
          askScheme(good.replace(setup.photo.id, "not-a-uuid")),
          askScheme(good.replace("zeke-file:", "https:")),
          askScheme(`${good}/more`),
          // Another message's id with this file: not a file the window shows.
          askScheme(
            messageFileUrl({ ...setup.photoPlace, messageId: setup.reportMessage.id }, "preview"),
          ),
          // A PDF: never served, only saved.
          askScheme(messageFileUrl(setup.reportPlace, "image")),
          // Another account's id.
          askScheme(messageFileUrl({ ...setup.photoPlace, accountId: grace.id }, "image")),
        ]),
      );
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        answers.map(() => 404),
      );
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 0);
      assert.strictEqual(fileRequests(setup, "GET", setup.report.id).length, 0);
    }),
  );

  it.effect("serves nothing for an account signed out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const answer = yield* run(setup, () =>
        Effect.gen(function* () {
          yield* (yield* Accounts).signOut(ada.id);
          yield* settleALot;
          return yield* askScheme(messageFileUrl(setup.photoPlace, "image"));
        }),
      );
      assert.notStrictEqual(answer.status, 200);
      assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 0);
    }),
  );

  it.effect("asks for one preview once, however many tiles ask at once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const address = messageFileUrl(setup.photoPlace, "preview");
      const answers = yield* run(setup, () =>
        Effect.gen(function* () {
          const gate = gateOn(setup, "GET", "/preview");
          const asks = yield* Effect.forEach([1, 2, 3], () => Effect.forkChild(askScheme(address)));
          yield* waitUntil(() => gate.reached() === 1, "the preview was asked for");
          yield* settleALot;
          gate.open();
          return yield* Effect.forEach(asks, Fiber.join);
        }),
      );
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        [200, 200, 200],
      );
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 1);
    }),
  );

  it.effect("remembers a file the server no longer has, and asks for it no more", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const upload = setup.files.uploads.find((candidate) => candidate.id === setup.photo.id);
      if (upload === undefined) throw new Error("No upload");
      upload.status = "removing";
      const [first, second, view] = yield* run(setup, (files) =>
        Effect.gen(function* () {
          const preview = yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
          const image = yield* askScheme(messageFileUrl(setup.photoPlace, "image"));
          return [preview, image, yield* files.view] as const;
        }),
      );
      assert.strictEqual(first.status, 404);
      assert.strictEqual(second.status, 404);
      assert.deepStrictEqual(view.unavailable, [{ accountId: ada.id, fileId: setup.photo.id }]);
      assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 0);
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 1);
      assert.deepStrictEqual(setup.views.at(-1)?.unavailable, view.unavailable);
    }),
  );

  it.effect("waits for the connection, then loads again once the server answers", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const address = messageFileUrl(setup.photoPlace, "preview");
      const [failedAnswer, waitingView, earlyView, retried, again] = yield* run(setup, (files) =>
        Effect.gen(function* () {
          setup.files.faults.push({ method: "GET", pathEnd: "/preview", answer: "network" });
          const failed = yield* askScheme(address);
          const waiting = yield* files.view;
          // The server answers soon after: too soon to ask again.
          yield* (yield* Messages).refresh;
          yield* settleALot;
          const early = yield* files.view;
          yield* TestClock.adjust(fileRetryPause);
          yield* (yield* Messages).refresh;
          const loadedAgain = yield* waitForFiles((view) => view.waiting.length === 0);
          return [failed, waiting, early, loadedAgain, yield* askScheme(address)] as const;
        }),
      );
      assert.strictEqual(failedAnswer.status, 503);
      assert.deepStrictEqual(waitingView.waiting, [
        { accountId: ada.id, fileId: setup.photo.id, rendition: "preview" },
      ]);
      assert.strictEqual(earlyView.waiting.length, 1);
      assert.deepStrictEqual(waitingView.attempts, []);
      assert.deepStrictEqual(retried.attempts, [
        { accountId: ada.id, fileId: setup.photo.id, attempt: 1 },
      ]);
      assert.strictEqual(again.status, 200);
      assert.deepStrictEqual(bytesOf(again), Array.from(setup.previewBytes));
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 2);
      assertQuietLogs(setup);
    }),
  );

  it.effect(
    "asks for the bytes as they are, and reads a picture whose length a proxy dropped",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const [preview, whole, short, long] = yield* run(setup, () =>
          Effect.gen(function* () {
            setup.files.faults.push(
              { method: "GET", pathEnd: "/preview", answer: "no-length" },
              { method: "GET", pathEnd: setup.photo.id, answer: "no-length" },
            );
            const previewAnswer = yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
            const wholeAnswer = yield* askScheme(messageFileUrl(setup.photoPlace, "image"));
            // Cut short or lengthened on the way: never passed off as the picture.
            setup.files.faults.push({
              method: "GET",
              pathEnd: setup.photo.id,
              answer: "no-length-short",
            });
            const shortExit = yield* Effect.exit(
              askScheme(messageFileUrl(setup.photoPlace, "image")),
            );
            setup.files.faults.push({
              method: "GET",
              pathEnd: setup.photo.id,
              answer: "no-length-long",
            });
            const longExit = yield* Effect.exit(
              askScheme(messageFileUrl(setup.photoPlace, "image")),
            );
            return [previewAnswer, wholeAnswer, shortExit, longExit] as const;
          }),
        );
        assert.strictEqual(preview.status, 200);
        assert.deepStrictEqual(bytesOf(preview), Array.from(setup.previewBytes));
        assert.strictEqual(whole.status, 200);
        assert.strictEqual(whole.headers.get("content-length"), String(setup.photoBytes.length));
        assert.deepStrictEqual(bytesOf(whole), Array.from(setup.photoBytes));
        // The body breaks: the `<img>` gets no picture.
        assert.isTrue(Exit.isFailure(short));
        assert.isTrue(Exit.isFailure(long));
        for (const request of fileRequests(setup, "GET", "")) {
          assert.strictEqual(request.headers["accept-encoding"], "identity");
        }
      }),
  );

  it.effect("streams at most four whole images at once", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const address = messageFileUrl(setup.photoPlace, "image");
      const [reachedWhileGated, answers] = yield* run(setup, () =>
        Effect.gen(function* () {
          const gate = gateOn(setup, "GET", setup.photo.id);
          const asks = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
            Effect.forkChild(askScheme(address)),
          );
          yield* waitUntil(() => gate.reached() === 4, "four images were asked for");
          yield* settleALot;
          const reached = gate.reached();
          gate.open();
          return [reached, yield* Effect.forEach(asks, Fiber.join)] as const;
        }),
      );
      assert.strictEqual(reachedWhileGated, 4);
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        [200, 200, 200, 200, 200],
      );
      assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 5);
    }),
  );

  it.effect("stops the server's read and gives its slot back when the window drops a picture", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const address = messageFileUrl(setup.photoPlace, "image");
      const ask = answerFileRequest({ method: "GET", url: address });
      const [stoppedBefore, reachedWhileFull, stoppedAfter, last] = yield* run(setup, () =>
        Effect.gen(function* () {
          for (let i = 0; i < 4; i += 1) {
            setup.files.faults.push({ method: "GET", pathEnd: setup.photo.id, answer: "held" });
          }
          // Four pictures stream, each holding its slot.
          const streaming = yield* Effect.forEach([1, 2, 3, 4], () => ask);
          const fifth = yield* Effect.forkChild(ask);
          yield* settleALot;
          const reached = fileRequests(setup, "GET", setup.photo.id).length;
          const before = setup.files.held.map((answer) => answer.stopped());
          // The window drops the first `<img>`: Chromium cancels its body.
          yield* Effect.promise(() => streaming[0]!.body!.cancel());
          const fifthAnswer = yield* Fiber.join(fifth);
          const after = setup.files.held.map((answer) => answer.stopped());
          for (const response of streaming.slice(1)) {
            yield* Effect.promise(() => response.body!.cancel());
          }
          return [before, reached, after, fifthAnswer.status] as const;
        }),
      );
      assert.deepStrictEqual(stoppedBefore, [false, false, false, false]);
      assert.strictEqual(reachedWhileFull, 4);
      // The cancelled picture's request was aborted, and the fifth took its slot.
      assert.deepStrictEqual(stoppedAfter, [true, false, false, false]);
      assert.strictEqual(last, 200);
      assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 5);
    }),
  );

  it.effect("refuses a preview of no length past the most a preview holds", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const [answer, view] = yield* run(setup, (files) =>
        Effect.gen(function* () {
          setup.files.faults.push({ method: "GET", pathEnd: "/preview", answer: "no-length-long" });
          return [
            yield* askScheme(messageFileUrl(setup.photoPlace, "preview")),
            yield* files.view,
          ] as const;
        }),
      );
      assert.strictEqual(answer.status, 503);
      assert.deepStrictEqual(view.waiting, [
        { accountId: ada.id, fileId: setup.photo.id, rendition: "preview" },
      ]);
      assert.deepStrictEqual(keptPreviews(setup), []);
    }),
  );

  it.effect(
    "refuses a preview whose header says more pixels than a preview may have, for the run",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const upload = setup.files.uploads.find((one) => one.id === setup.photo.id);
        if (upload === undefined) throw new Error("No upload");
        // 256 KiB at most, of a picture 20,000 pixels square: never handed to the window.
        upload.preview = pngBytes(700, 20_000, 20_000);
        const [first, again, view] = yield* run(setup, (files) =>
          Effect.gen(function* () {
            const answer = yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
            // The server answers the account again, and time passes: still
            // nothing asks for it, since the same bytes would come.
            yield* (yield* Messages).refresh;
            yield* TestClock.adjust(fileRetryPause * 2);
            yield* settleALot;
            const later = yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
            return [answer, later, yield* files.view] as const;
          }),
        );
        assert.strictEqual(first.status, 404);
        assert.strictEqual(again.status, 404);
        assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 1);
        assert.deepStrictEqual(view.waiting, []);
        assert.deepStrictEqual(view.refused, [refused(setup.photo.id, "preview")]);
        assert.deepStrictEqual(keptPreviews(setup), []);
        // No warning for it, once or per retry.
        assert.isFalse(logged.some((line) => line.includes("could not be read")));
      }),
  );

  it.effect(
    "refuses a whole image whose own header says more than a tile or the large view may decode",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const posted = setup.messageRoutes.post(setup.general, grace, "Huge, said small or not");
        // Small in bytes, with no preview: a tile would show it whole. Its
        // header says 20,000 pixels square; the uploader said nothing.
        const unsaid = setup.files.sendFile(posted, {
          name: "unsaid.png",
          bytes: pngBytes(3000, 20_000, 20_000),
        });
        // The uploader said 64 by 48: a lie the header gives away.
        const lying = setup.files.sendFile(posted, {
          name: "lying.png",
          bytes: pngBytes(3000, 20_000, 20_000),
          width: 64,
          height: 48,
        });
        // 5,000 by 5,000: past a tile's 4 megapixels, within the large view's 100.
        const middling = setup.files.sendFile(posted, {
          name: "middling.png",
          bytes: pngBytes(3000, 5_000, 5_000),
        });
        const [answers, again, view] = yield* run(setup, (files) =>
          Effect.gen(function* () {
            yield* waitForMessages((current) => (current.channel?.messages.length ?? 0) >= 3);
            const ask = (fileId: string, rendition: "preview" | "image") =>
              askScheme(messageFileUrl(setup.placeOf(posted, fileId), rendition));
            const asked = [
              yield* ask(unsaid.id, "preview"),
              yield* ask(unsaid.id, "image"),
              yield* ask(lying.id, "preview"),
              yield* ask(lying.id, "image"),
              yield* ask(middling.id, "preview"),
              yield* ask(middling.id, "image"),
            ];
            // Refused for the run: asked again, nothing reaches the server.
            const before = fileRequests(setup, "GET", unsaid.id).length;
            yield* ask(unsaid.id, "preview");
            yield* ask(unsaid.id, "image");
            const after = fileRequests(setup, "GET", unsaid.id).length - before;
            return [asked, after, yield* files.view] as const;
          }),
        );
        assert.deepStrictEqual(
          answers.map((answer) => answer.status),
          [404, 404, 404, 404, 404, 200],
        );
        assert.deepStrictEqual(
          Array.from(answers[5]?.bytes ?? []),
          Array.from(pngBytes(3000, 5_000, 5_000)),
        );
        assert.strictEqual(again, 0);
        assert.sameDeepMembers(
          [...view.refused],
          [
            refused(unsaid.id, "preview"),
            refused(unsaid.id, "image"),
            refused(lying.id, "preview"),
            refused(lying.id, "image"),
            refused(middling.id, "preview"),
          ],
        );
        assert.deepStrictEqual(view.waiting, []);
        assertQuietLogs(setup);
      }),
  );

  it.effect(
    "serves a whole image whose header says a small size, said by the uploader or not",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const posted = setup.messageRoutes.post(setup.general, grace, "Small");
        const bytes = pngBytes(3000, 640, 480);
        const unsaid = setup.files.sendFile(posted, { name: "small.png", bytes });
        const [tile, large] = yield* run(setup, () =>
          Effect.gen(function* () {
            yield* waitForMessages((current) => (current.channel?.messages.length ?? 0) >= 3);
            return [
              yield* askScheme(messageFileUrl(setup.placeOf(posted, unsaid.id), "preview")),
              yield* askScheme(messageFileUrl(setup.placeOf(posted, unsaid.id), "image")),
            ] as const;
          }),
        );
        assert.strictEqual(tile.status, 200);
        assert.deepStrictEqual(bytesOf(tile), Array.from(bytes));
        assert.strictEqual(large.status, 200);
        assert.deepStrictEqual(bytesOf(large), Array.from(bytes));
        // One request each: the header was read from the stream, not asked for again.
        assert.strictEqual(fileRequests(setup, "GET", unsaid.id).length, 2);
      }),
  );

  it.effect("loads again at the person's Try again", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const view = yield* run(setup, () =>
        Effect.gen(function* () {
          setup.files.faults.push({
            method: "GET",
            pathEnd: setup.photo.id,
            answer: { status: 503, body: { _tag: "Unavailable", message: "Not now." } },
          });
          assert.strictEqual(
            (yield* askScheme(messageFileUrl(setup.photoPlace, "image"))).status,
            503,
          );
          const handlers = yield* makeMessageFilesIpcHandlers;
          // A bad id changes nothing.
          yield* handlers[IpcChannel.retryMessageFile]({ accountId: ada.id, fileId: "nope" });
          return yield* handlers[IpcChannel.retryMessageFile]({
            accountId: ada.id,
            fileId: setup.photo.id,
          });
        }),
      );
      assert.deepStrictEqual(view.waiting, []);
      assert.deepStrictEqual(view.attempts, [
        { accountId: ada.id, fileId: setup.photo.id, attempt: 1 },
      ]);
    }),
  );

  it.effect("a whole image that failed leaves the file's tile alone", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const view = yield* run(setup, (files) =>
        Effect.gen(function* () {
          setup.files.faults.push({
            method: "GET",
            pathEnd: setup.photo.id,
            answer: { status: 503, body: { _tag: "Unavailable", message: "Not now." } },
          });
          assert.strictEqual(
            (yield* askScheme(messageFileUrl(setup.photoPlace, "image"))).status,
            503,
          );
          return yield* files.view;
        }),
      );
      // Only the large view's rendition waits: the tile shows on.
      assert.deepStrictEqual(view.waiting, [
        { accountId: ada.id, fileId: setup.photo.id, rendition: "image" },
      ]);
      assert.isFalse(fileStateOf(view, ada.id, setup.photo.id).waiting);
    }),
  );
});

const refusedForFiles = { status: 401, body: { _tag: "NotSignedIn", message: "Sign in." } };

/**
 * Holds each check of a token (`GET /api/me`) until released, so the
 * account is seen being checked; returns how many were asked and a
 * release of those held.
 */
const holdChecks = (setup: AdaWorld) => {
  const answering = setup.world.server.answer;
  const held: Array<() => void> = [];
  let asked = 0;
  setup.world.server.answer = async (input, init) => {
    const response = await answering(input, init);
    if (requestUrl(input).pathname === "/api/me") {
      asked += 1;
      await new Promise<void>((resolve) => held.push(resolve));
    }
    return response;
  };
  return {
    asked: () => asked,
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
  };
};

/** Releases the held checks and waits until the account is signed in again. */
const confirm = (checks: ReturnType<typeof holdChecks>, before: number) =>
  Effect.gen(function* () {
    yield* waitUntil(() => checks.asked() > before, "the token was checked");
    yield* settleALot;
    checks.release();
    yield* waitForView((view) => view.accounts[0]?.status === "signed-in");
    yield* settleALot;
  });

describe("A token the server refuses for files", () => {
  it.effect("waits for Accounts to confirm it, goes on once, then only for the person", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const image = messageFileUrl(setup.photoPlace, "image");
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          const checks = holdChecks(setup);
          setup.files.faults.push({ method: "GET", pathEnd: "/preview", answer: refusedForFiles });
          assert.strictEqual(
            (yield* askScheme(messageFileUrl(setup.photoPlace, "preview"))).status,
            503,
          );
          // Refused: not used by itself while it is checked.
          yield* waitUntil(() => checks.asked() === 1, "the token was checked");
          assert.strictEqual((yield* askScheme(image)).status, 503);
          assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 0);
          // Confirmed: it goes on by itself, once; refused again, it is
          // doubted, and nothing asks `Accounts` again by itself.
          yield* confirm(checks, 0);
          setup.files.faults.push({
            method: "GET",
            pathEnd: setup.photo.id,
            answer: refusedForFiles,
          });
          assert.strictEqual((yield* askScheme(image)).status, 503);
          assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 1);
          yield* settleALot;
          assert.strictEqual(checks.asked(), 1);
          assert.strictEqual((yield* askScheme(image)).status, 503);
          assert.strictEqual(fileRequests(setup, "GET", setup.photo.id).length, 1);
          // The person's download uses it, and its success clears the doubt.
          yield* files.downloadFile(setup.reportPlace);
          yield* waitForFiles((view) => view.downloads[0]?.status === "done");
          assert.strictEqual((yield* askScheme(image)).status, 200);
        }),
      );
    }),
  );

  it.effect("after a read that worked, takes a 401 as the first", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const image = messageFileUrl(setup.photoPlace, "image");
      const preview = messageFileUrl(setup.photoPlace, "preview");
      yield* run(setup, () =>
        Effect.gen(function* () {
          const checks = holdChecks(setup);
          setup.files.faults.push({ method: "GET", pathEnd: "/preview", answer: refusedForFiles });
          assert.strictEqual((yield* askScheme(preview)).status, 503);
          yield* confirm(checks, 0);
          assert.strictEqual((yield* askScheme(preview)).status, 200);
          // Refused again after that success: checked again, and goes on again.
          setup.files.faults.push({
            method: "GET",
            pathEnd: setup.photo.id,
            answer: refusedForFiles,
          });
          assert.strictEqual((yield* askScheme(image)).status, 503);
          yield* confirm(checks, 1);
          assert.strictEqual(checks.asked(), 2);
          assert.strictEqual((yield* askScheme(image)).status, 200);
        }),
      );
    }),
  );
});

describe("Previews on the disk", () => {
  it.effect("keeps at most the limit, dropping the least recently used", () =>
    Effect.gen(function* () {
      // Room for two previews of 700 bytes, not three.
      const setup = adaWorld({ previewsMaxBytes: 2000 });
      const extra = [1, 2].map((n) => {
        const message = setup.messageRoutes.post(setup.general, grace, `Photo ${n}`);
        const file = setup.files.sendFile(message, {
          name: `photo ${n}.png`,
          bytes: pngBytes(3000 + n),
          preview: pngBytes(700),
        });
        return setup.placeOf(message, file.id);
      });
      const [b, c] = extra;
      if (b === undefined || c === undefined) throw new Error("No photos");
      const a = setup.photoPlace;
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitForMessages((view) => (view.channel?.messages.length ?? 0) >= 4);
          yield* askScheme(messageFileUrl(a, "preview"));
          yield* askScheme(messageFileUrl(b, "preview"));
          // A is used again: B is now the least recently used.
          yield* askScheme(messageFileUrl(a, "preview"));
          yield* askScheme(messageFileUrl(c, "preview"));
          yield* settleALot;
        }),
      );
      const kept = keptPreviews(setup).map((file) => path.basename(file, ".png"));
      assert.sameMembers(kept, [a.fileId, c.fileId]);
      assert.strictEqual(fileRequests(setup, "GET", "/preview").length, 3);
    }),
  );

  it.effect("leave with the cache when the account signs out", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
          assert.strictEqual(keptPreviews(setup).length, 1);
          yield* (yield* Accounts).signOut(ada.id);
          yield* waitUntil(
            () =>
              readdirSync(setup.cacheFolder).every(
                (name) => !name.includes(".previews") && !name.endsWith(".deleted"),
              ),
            "the previews were deleted",
          );
        }),
      );
      assert.deepStrictEqual(keptPreviews(setup), []);
    }),
  );

  it.effect("leave with the server copies when the server rejects the token", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
          assert.strictEqual(keptPreviews(setup).length, 1);
          setup.world.server.sessions.delete(setup.token);
          yield* (yield* Accounts).checkAccounts;
          yield* waitUntil(() => !existsSync(previewsFolderOf(setup)), "the previews were deleted");
        }),
      );
      assert.deepStrictEqual(keptPreviews(setup), []);
    }),
  );

  it.effect(
    "carry how many files a copied message did not carry over, kept in the cache, and none once it is deleted",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const copied = setup.messageRoutes.post(setup.general, grace, "");
        copied.filesNotCopied = 3;
        const key = { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id };
        const columnOf = () => {
          const raw = new DatabaseSync(path.join(setup.cacheFolder, cacheFileName(ada.id)));
          try {
            return raw
              .prepare("SELECT files_not_copied FROM messages WHERE message_id = ?")
              .get(copied.id)?.["files_not_copied"];
          } finally {
            raw.close();
          }
        };
        yield* run(setup, () =>
          Effect.gen(function* () {
            const shown = yield* waitForMessages(
              (view) => view.channel?.messages.some((one) => one.id === copied.id) === true,
            );
            const message = shown.channel?.messages.find((one) => one.id === copied.id);
            assert.strictEqual(message?.filesNotCopied, 3);
            assert.strictEqual(message?.text, "");
            // Every other message has none, and says nothing of it.
            assert.isFalse(
              shown.channel?.messages.some(
                (one) => one.id !== copied.id && one.filesNotCopied !== undefined,
              ),
            );
            // Kept in the cache, so the line shows offline too.
            const cached = yield* (yield* Cache).newestMessages(key, 50);
            assert.strictEqual(
              cached?.messages.find((one) => one.id === copied.id)?.filesNotCopied,
              3,
            );
            assert.strictEqual(columnOf(), 3);
            // Deleted: its tombstone keeps none.
            const [deleted] = setup.messageRoutes.remove(copied);
            yield* (yield* Messages).messagesChanged(key, deleted?.change ?? 0);
            yield* waitForMessages(
              (view) => view.channel?.messages.every((one) => one.id !== copied.id) === true,
            );
            yield* waitUntil(() => columnOf() === 0, "the tombstone keeps no count");
          }),
        );
      }),
  );

  it.effect("leave the disk when their message is deleted", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const [before, answer] = yield* run(setup, () =>
        Effect.gen(function* () {
          yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
          const kept = keptPreviews(setup);
          const [deleted] = setup.messageRoutes.remove(setup.photoMessage);
          yield* (yield* Messages).messagesChanged(
            { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id },
            deleted?.change ?? 0,
          );
          yield* waitUntil(() => keptPreviews(setup).length === 0, "the preview was deleted");
          return [kept, yield* askScheme(messageFileUrl(setup.photoPlace, "preview"))] as const;
        }),
      );
      assert.strictEqual(before.length, 1);
      assert.strictEqual(answer.status, 404);
    }),
  );

  it.effect("are not kept for a message read deleted while the file was busy", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const key = { accountId: ada.id, workspaceId: setup.engine, channelId: setup.general.id };
          // Another program holds the file: the delete is read, its write skipped.
          const raw = new DatabaseSync(path.join(setup.cacheFolder, cacheFileName(ada.id)));
          raw.exec("PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE;");
          const [deleted] = setup.messageRoutes.remove(setup.photoMessage);
          yield* (yield* Messages).messagesChanged(key, deleted?.change ?? 0);
          yield* waitForMessages(
            (view) =>
              view.channel?.messages.every((message) => message.id !== setup.photoMessage.id) ===
              true,
          );
          raw.exec("ROLLBACK");
          raw.close();
          // A preview fetched before the delete lands after it.
          yield* (yield* Cache).savePreview(
            key,
            { id: setup.photoMessage.id, sequence: setup.photoMessage.sequence },
            setup.photo.id,
            "png",
            setup.previewBytes,
          );
        }),
      );
      assert.deepStrictEqual(keptPreviews(setup), []);
    }),
  );

  it.effect("leave the disk with their run, once no channel names it", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* askScheme(messageFileUrl(setup.photoPlace, "preview"));
          assert.strictEqual(keptPreviews(setup).length, 1);
          // Too far behind to catch up: the run goes, and its previews.
          yield* (yield* Cache).emptyRun({
            accountId: ada.id,
            workspaceId: setup.engine,
            channelId: setup.general.id,
          });
          yield* waitUntil(() => keptPreviews(setup).length === 0, "the run's previews went");
        }),
      );
      assert.isTrue(existsSync(previewsFolderOf(setup)));
    }),
  );

  it.effect("of an account not saved leave at start-up", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const stray = path.join(setup.cacheFolder, previewsFolderName(cacheFileName(grace.id)));
      mkdirSync(path.join(stray, "run", "message"), { recursive: true });
      writeFileSync(path.join(stray, "run", "message", "file.png"), pngBytes(100));
      yield* run(setup, () =>
        waitUntil(
          () => readdirSync(setup.cacheFolder).every((name) => !name.endsWith(".deleted")),
          "the stray folder was deleted",
        ),
      );
      assert.isFalse(existsSync(stray));
    }),
  );

  it.effect("are kept only for a message of a cached run", () =>
    Effect.gen(function* () {
      // No cache file to hold the run: served, never kept.
      const setup = adaWorld({ noCache: true });
      const answer = yield* run(setup, () =>
        askScheme(messageFileUrl(setup.photoPlace, "preview")),
      );
      assert.strictEqual(answer.status, 200);
      assert.deepStrictEqual(keptPreviews(setup), []);
    }),
  );
});

describe("Downloads", () => {
  it.effect("streams a large file to the Downloads folder and shows it in Finder", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const view = yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeMessageFilesIpcHandlers;
          yield* handlers[IpcChannel.downloadMessageFile]({ place: setup.reportPlace });
          return yield* waitForFiles((current) =>
            current.downloads.some((download) => download.status === "done"),
          );
        }),
      );
      const saved = path.join(setup.downloads.folder, "report.pdf");
      assert.deepStrictEqual(view.downloads, [
        {
          accountId: ada.id,
          fileId: setup.report.id,
          status: "done",
          received: setup.reportBytes.length,
          size: setup.reportBytes.length,
          savedName: "report.pdf",
        },
      ]);
      assert.isTrue(readFileSync(saved).equals(Buffer.from(setup.reportBytes)));
      assert.deepStrictEqual(setup.downloads.shown, [saved]);
      // Marked before it took its name, under its temporary name.
      assert.strictEqual(setup.downloads.marked.length, 1);
      assert.notStrictEqual(setup.downloads.marked[0], saved);
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), ["report.pdf"]);
      assertQuietLogs(setup);
    }),
  );

  it.effect("never overwrites a file: a taken name gets a number", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      writeFileSync(path.join(setup.downloads.folder, "report.pdf"), "mine");
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadFile(setup.reportPlace);
          const first = yield* waitForFiles((view) => view.downloads[0]?.status === "done");
          assert.strictEqual(first.downloads[0]?.savedName, "report (1).pdf");
          yield* files.downloadFile(setup.reportPlace);
          yield* waitUntil(() => setup.downloads.shown.length === 2, "the second copy was saved");
          // Show in Finder shows the latest copy, the one the view names.
          const second = yield* files.view;
          assert.strictEqual(second.downloads[0]?.savedName, "report (2).pdf");
          yield* files.showDownloadedFile(ada.id, setup.report.id);
          assert.strictEqual(
            setup.downloads.shown[2],
            path.join(setup.downloads.folder, "report (2).pdf"),
          );
        }),
      );
      assert.sameMembers(readdirSync(setup.downloads.folder), [
        "report.pdf",
        "report (1).pdf",
        "report (2).pdf",
      ]);
      assert.strictEqual(
        readFileSync(path.join(setup.downloads.folder, "report.pdf"), "utf8"),
        "mine",
      );
    }),
  );

  it.effect("saves a hostile name inside the Downloads folder only", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const message = setup.messageRoutes.post(setup.general, grace, "Hostile");
      const file = setup.files.sendFile(message, {
        name: "../../.ssh/evil.sh",
        bytes: patternBytes(100),
      });
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* waitForMessages((view) => (view.channel?.messages.length ?? 0) >= 3);
          yield* files.downloadFile(setup.placeOf(message, file.id));
          yield* waitForFiles((view) => view.downloads[0]?.status === "done");
        }),
      );
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), ["evil.sh"]);
    }),
  );

  it.effect("leaves nothing under the name when the download breaks", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const view = yield* run(setup, (files) =>
        Effect.gen(function* () {
          setup.files.faults.push({ method: "GET", pathEnd: setup.report.id, answer: "cut" });
          yield* files.downloadFile(setup.reportPlace);
          return yield* waitForFiles((current) => current.downloads[0]?.status === "failed");
        }),
      );
      assert.strictEqual(view.downloads[0]?.status, "failed");
      // The temporary file went before the failure was told.
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), []);
      assert.deepStrictEqual(setup.downloads.shown, []);
    }),
  );

  it.effect("saves a file whose length a proxy dropped, when its bytes add up to its size", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const [whole, short] = yield* run(setup, (files) =>
        Effect.gen(function* () {
          setup.files.faults.push({ method: "GET", pathEnd: setup.report.id, answer: "no-length" });
          yield* files.downloadFile(setup.reportPlace);
          const saved = yield* waitForFiles((view) => view.downloads[0]?.status === "done");
          setup.files.faults.push({
            method: "GET",
            pathEnd: setup.report.id,
            answer: "no-length-short",
          });
          yield* files.downloadFile(setup.reportPlace);
          const failed = yield* waitForFiles((view) => view.downloads[0]?.status === "failed");
          return [saved, failed] as const;
        }),
      );
      assert.strictEqual(whole.downloads[0]?.received, setup.reportBytes.length);
      assert.strictEqual(short.downloads[0]?.status, "failed");
      // The short one left nothing: only the first copy is there.
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), ["report.pdf"]);
      assert.isTrue(
        readFileSync(path.join(setup.downloads.folder, "report.pdf")).equals(
          Buffer.from(setup.reportBytes),
        ),
      );
    }),
  );

  it.effect("fails, saving nothing, when the download cannot be marked quarantined", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      setup.downloads.canMark = false;
      const view = yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadFile(setup.reportPlace);
          return yield* waitForFiles((current) => current.downloads[0]?.status === "failed");
        }),
      );
      assert.strictEqual(view.downloads[0]?.status, "failed");
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), []);
      assert.deepStrictEqual(setup.downloads.shown, []);
      assertQuietLogs(setup);
    }),
  );

  it.effect("sweeps the temporary files a crash left, at the run's first download", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const folder = setup.downloads.folder;
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const stale = `.zeke-download-${crypto.randomUUID()}`;
      const fresh = `.zeke-download-${crypto.randomUUID()}`;
      const staleFolder = `.zeke-download-${crypto.randomUUID()}`;
      const notOurs = ".zeke-download-mine";
      for (const name of [stale, fresh, notOurs]) writeFileSync(path.join(folder, name), "x");
      mkdirSync(path.join(folder, staleFolder));
      for (const name of [stale, staleFolder, notOurs]) {
        utimesSync(path.join(folder, name), twoDaysAgo, twoDaysAgo);
      }
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadFile(setup.reportPlace);
          yield* waitForFiles((view) => view.downloads[0]?.status === "done");
          yield* waitUntil(() => !existsSync(path.join(folder, stale)), "the stale file went");
        }),
      );
      assert.sameMembers(readdirSync(folder), ["report.pdf", fresh, staleFolder, notOurs]);
    }),
  );

  it.effect("saves nothing for an account signed out while its download was placed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const gate = Promise.withResolvers<void>();
      setup.downloads.markGate = gate.promise;
      const leftover = () => readdirSync(setup.downloads.folder);
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadFile(setup.reportPlace);
          // Written whole, it waits for its mark.
          yield* waitUntil(
            () => leftover().length === 1 && setup.downloads.marked.length === 0,
            "the download was written",
          );
          yield* settleALot;
          yield* (yield* Accounts).signOut(ada.id);
          yield* settleALot;
          gate.resolve();
          yield* waitUntil(() => leftover().length === 0, "the temporary file went");
          yield* settleALot;
        }),
      );
      assert.deepStrictEqual(leftover(), []);
      assert.deepStrictEqual(setup.downloads.shown, []);
    }),
  );

  it.effect("starts one download however often it is pressed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          const gate = gateOn(setup, "GET", setup.report.id);
          yield* files.downloadFile(setup.reportPlace);
          yield* waitUntil(() => gate.reached() === 1, "the download started");
          yield* files.downloadFile(setup.reportPlace);
          yield* files.downloadFile(setup.reportPlace);
          yield* settleALot;
          gate.open();
          yield* waitForFiles((view) => view.downloads[0]?.status === "done");
        }),
      );
      assert.strictEqual(fileRequests(setup, "GET", setup.report.id).length, 1);
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), ["report.pdf"]);
    }),
  );

  it.effect("says a file the server no longer has is gone", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const upload = setup.files.uploads.find((candidate) => candidate.id === setup.report.id);
      if (upload === undefined) throw new Error("No upload");
      upload.status = "removing";
      const view = yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadFile(setup.reportPlace);
          return yield* waitForFiles((current) => current.downloads[0]?.status === "gone");
        }),
      );
      assert.deepStrictEqual(view.unavailable, [{ accountId: ada.id, fileId: setup.report.id }]);
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), []);
    }),
  );

  it.effect("does nothing for a file the window does not show", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const view = yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeMessageFilesIpcHandlers;
          yield* handlers[IpcChannel.downloadMessageFile]({
            place: { ...setup.reportPlace, messageId: setup.photoMessage.id },
          });
          yield* handlers[IpcChannel.downloadMessageFile]({ place: { fileId: "../x" } });
          yield* settleALot;
          return yield* (yield* MessageFiles).view;
        }),
      );
      assert.deepStrictEqual(view.downloads, []);
      assert.strictEqual(fileRequests(setup, "GET", setup.report.id).length, 0);
    }),
  );
});

/** A body that sends `first`, then nothing, for as long as it is read. */
const silentAfter = (first: Uint8Array) => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first);
    },
  });
  return {
    file: {
      kind: "png" as const,
      media: null,
      size: undefined,
      body,
      cancel: () => (cancelled += 1),
    },
    cancelled: () => cancelled,
  };
};

describe("A whole image's stream", () => {
  it.effect("breaks, and gives its slot back once, when the server goes silent", () =>
    Effect.gen(function* () {
      const source = silentAfter(new Uint8Array(10));
      let ended = 0;
      const stream = exactBody(source.file, 100, () => (ended += 1), 20);
      const read = yield* Effect.promise(() =>
        new Response(stream).arrayBuffer().then(
          () => "read",
          () => "broke",
        ),
      );
      assert.strictEqual(read, "broke");
      assert.strictEqual(ended, 1);
      assert.isAtLeast(source.cancelled(), 1);
    }),
  );

  it.effect("stops, and gives its slot back, when the window reads nothing", () =>
    Effect.gen(function* () {
      const source = silentAfter(new Uint8Array(10));
      let ended = 0;
      exactBody(source.file, 10, () => (ended += 1), 20);
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 80)));
      assert.strictEqual(ended, 1);
    }),
  );
});

/** Slack people's ids, and what the server answers for each one's picture. */
const people = {
  shown: "00000000-0000-4000-8000-00000000a001",
  gone: "00000000-0000-4000-8000-00000000a002",
  long: "00000000-0000-4000-8000-00000000a003",
  svg: "00000000-0000-4000-8000-00000000a004",
  huge: "00000000-0000-4000-8000-00000000a005",
  elsewhere: "00000000-0000-4000-8000-00000000a006",
};

/** Ada's world, with a message from each Slack person but `elsewhere`, and the picture route. */
const slackWorld = () => {
  const setup = adaWorld();
  for (const [key, slackPersonId] of Object.entries(people)) {
    if (key === "elsewhere") continue;
    const message = setup.messageRoutes.post(setup.general, grace, `From Slack ${key}`);
    message.slackAuthor = {
      slackPersonId,
      name: "Dana Okafor",
      kind: "person",
      company: null,
      hasPicture: true,
    };
  }
  const pictures = new Map<string, () => Response>([
    [
      people.shown,
      () => new Response(pngBytes(400, 72, 72), { headers: { "content-type": "image/png" } }),
    ],
    [
      people.gone,
      () => Response.json({ _tag: "SlackPersonNotFound", message: "None." }, { status: 404 }),
    ],
    [
      people.long,
      () =>
        new Response(pngBytes(300 * 1024, 72, 72), { headers: { "content-type": "image/png" } }),
    ],
    [
      people.svg,
      () =>
        new Response(new TextEncoder().encode("<svg/>"), {
          headers: { "content-type": "image/png" },
        }),
    ],
    [
      people.huge,
      () => new Response(pngBytes(400, 4096, 4096), { headers: { "content-type": "image/png" } }),
    ],
    [
      people.elsewhere,
      () => new Response(pngBytes(400, 72, 72), { headers: { "content-type": "image/png" } }),
    ],
  ]);
  const asked: Array<string> = [];
  const answering = setup.world.server.answer;
  setup.world.server.answer = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const match = /^\/api\/workspaces\/[^/]+\/slack\/people\/([^/]+)\/picture$/.exec(url.pathname);
    if (match === null) {
      return answering(input, init);
    }
    asked.push(match[1] ?? "");
    const respond = pictures.get(match[1] ?? "");
    return respond === undefined ? new Response("", { status: 500 }) : respond();
  };
  return { setup, asked };
};

const addressOf = (setup: AdaWorld, slackPersonId: string) =>
  slackPictureUrl({ accountId: ada.id, workspaceId: setup.engine, slackPersonId });

describe("Workspace pictures through the app's scheme", () => {
  it.effect("serves the picture the list names, as an image only, and nothing but a GET", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const picture = pngBytes(400, 72, 72);
      const workspace = setup.world.server.workspaces.find((one) => one.id === setup.engine);
      if (workspace === undefined) throw new Error("No workspace");
      workspace.iconVersions = 2;
      workspace.icon = { version: 2, kind: "png", bytes: picture };
      const address = (version: number) =>
        workspaceIconPictureUrl({ accountId: ada.id, workspaceId: setup.engine, version });
      const [listed, older, posted] = yield* run(setup, () =>
        Effect.all([
          askScheme(address(2)),
          askScheme(address(1)),
          askScheme(address(2), { method: "POST" }),
        ]),
      );
      assert.strictEqual(listed.status, 200);
      assert.strictEqual(listed.headers.get("content-type"), "image/png");
      assert.strictEqual(listed.headers.get("x-content-type-options"), "nosniff");
      assert.strictEqual(listed.headers.get("cache-control"), "no-store");
      assert.deepStrictEqual(bytesOf(listed), Array.from(picture));
      assert.strictEqual(older.status, 404);
      assert.strictEqual(posted.status, 404);
      assert.lengthOf(
        setup.world.server.requests.filter(
          (request) => request.path === `/api/workspaces/${setup.engine}/icon`,
        ),
        1,
      );
    }),
  );
});

describe("Slack pictures through the app's scheme", () => {
  it.effect("serves a shown Slack author's picture, asked once, then from memory", () =>
    Effect.gen(function* () {
      const { setup, asked } = slackWorld();
      const [first, second] = yield* run(setup, () =>
        Effect.all(
          [askScheme(addressOf(setup, people.shown)), askScheme(addressOf(setup, people.shown))],
          {
            concurrency: "unbounded",
          },
        ),
      );
      for (const answer of [first, second]) {
        assert.strictEqual(answer.status, 200);
        assert.strictEqual(answer.headers.get("content-type"), "image/png");
        assert.strictEqual(answer.headers.get("x-content-type-options"), "nosniff");
        assert.deepStrictEqual(bytesOf(answer), Array.from(pngBytes(400, 72, 72)));
      }
      assert.deepStrictEqual(asked, [people.shown]);
    }),
  );

  it.effect(
    "refuses a picture the server has not, one too long, one not an image, one too large to draw, an author not on screen, and anything but a GET",
    () =>
      Effect.gen(function* () {
        const { setup, asked } = slackWorld();
        const answers = yield* run(setup, () =>
          Effect.gen(function* () {
            const statuses: Array<number> = [];
            for (const slackPersonId of [people.gone, people.long, people.svg, people.huge]) {
              statuses.push((yield* askScheme(addressOf(setup, slackPersonId))).status);
              // Remembered as none: not asked again meanwhile.
              statuses.push((yield* askScheme(addressOf(setup, slackPersonId))).status);
            }
            statuses.push((yield* askScheme(addressOf(setup, people.elsewhere))).status);
            statuses.push(
              (yield* askScheme(addressOf(setup, people.shown), { method: "POST" })).status,
            );
            statuses.push(
              (yield* askScheme(addressOf(setup, people.shown).replace(ada.id, "not an id")))
                .status,
            );
            return statuses;
          }),
        );
        assert.deepStrictEqual(answers, Array(11).fill(404));
        assert.deepStrictEqual(asked, [people.gone, people.long, people.svg, people.huge]);
        const logs = logged.join("\n");
        for (const id of Object.values(people)) {
          assert.notInclude(logs, id);
        }
      }),
  );

  it.effect(
    "serves the picture of someone only in Slack among a shown message's thread's repliers, and never of one with none",
    () =>
      Effect.gen(function* () {
        const { setup, asked } = slackWorld();
        // No message of theirs is on screen: only the reply line names them.
        const replier = people.elsewhere;
        const withoutPicture = "00000000-0000-4000-8000-00000000a008";
        const parent = setup.messageRoutes.post(setup.general, grace, "A question");
        for (const [slackPersonId, hasPicture] of [
          [replier, true],
          [withoutPicture, false],
        ] as const) {
          const reply = setup.messageRoutes.post(
            setup.general,
            grace,
            "From Slack, in the thread",
            crypto.randomUUID(),
            null,
            parent,
          );
          reply.slackAuthor = {
            slackPersonId,
            name: "Dana Okafor",
            kind: "person",
            company: null,
            hasPicture,
          };
        }
        const statuses = yield* run(setup, () =>
          Effect.all([
            askScheme(addressOf(setup, replier)),
            askScheme(addressOf(setup, withoutPicture)),
          ]),
        );
        assert.deepStrictEqual(
          statuses.map((answer) => answer.status),
          [200, 404],
        );
        // Only the replier with a picture was asked of the server.
        assert.notInclude(asked, withoutPicture);
      }),
  );

  it.effect("asks again for a picture remembered as none once that has expired", () =>
    Effect.gen(function* () {
      const { setup, asked } = slackWorld();
      const statuses = yield* run(setup, () =>
        Effect.gen(function* () {
          const first = (yield* askScheme(addressOf(setup, people.gone))).status;
          const meanwhile = (yield* askScheme(addressOf(setup, people.gone))).status;
          yield* TestClock.adjust(noneLifetimeMillis);
          const after = (yield* askScheme(addressOf(setup, people.gone))).status;
          return [first, meanwhile, after];
        }),
      );
      assert.deepStrictEqual(statuses, [404, 404, 404]);
      assert.deepStrictEqual(asked, [people.gone, people.gone]);
    }),
  );

  it.effect("forgets what it kept when another workspace is selected", () =>
    Effect.gen(function* () {
      const { setup, asked } = slackWorld();
      const other = setup.world.server.addWorkspace("Compilers", [
        [ada, "owner"],
        [grace, "member"],
      ]);
      const statuses = yield* run(setup, () =>
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          const first = (yield* askScheme(addressOf(setup, people.shown))).status;
          // From memory: not asked again.
          const again = (yield* askScheme(addressOf(setup, people.shown))).status;
          yield* workspaces.select(ada.id, other);
          yield* waitForWorkspaces((view) => view.selected?.workspaceId === other);
          yield* workspaces.select(ada.id, setup.engine);
          yield* waitForWorkspaces((view) => view.selected?.workspaceId === setup.engine);
          yield* waitForMessages(
            (view) =>
              view.channel?.workspaceId === setup.engine &&
              view.channel.status === "loaded" &&
              view.channel.messages.length >= 2,
          );
          const back = (yield* askScheme(addressOf(setup, people.shown))).status;
          return [first, again, back];
        }),
      );
      assert.deepStrictEqual(statuses, [200, 200, 200]);
      assert.deepStrictEqual(asked, [people.shown, people.shown]);
    }),
  );
});

/**
 * Grace's message in "general" with three link previews: one with an image
 * and an icon, one with neither, and one still loading; and the pictures
 * the fake server holds for some (`linkPreviewPictures`).
 */
const previewWorld = () => {
  const setup = adaWorld();
  const message = setup.messageRoutes.post(
    setup.general,
    grace,
    "Read https://ledger.example/billing and https://fernhill.example/ and https://slow.example/",
  );
  message.linkPreviews = [
    {
      position: 0,
      url: "https://ledger.example/billing",
      state: "ready",
      source: "page",
      siteName: "The Daily Ledger",
      title: "Why small teams move to annual billing",
      hasImage: true,
      hasIcon: true,
      imageWidth: 1200,
      imageHeight: 630,
    },
    {
      position: 1,
      url: "https://fernhill.example/",
      state: "ready",
      source: "page",
      title: "Fernhill pricing",
      hasImage: false,
      hasIcon: false,
    },
    {
      position: 2,
      url: "https://slow.example/",
      state: "loading",
      source: "page",
      hasImage: false,
      hasIcon: false,
    },
  ];
  const pictures = setup.messageRoutes.hooks.linkPreviewPictures;
  pictures.set(`${message.id}/0/image`, { bytes: pngBytes(4000, 1200, 630), type: "image/png" });
  pictures.set(`${message.id}/0/icon`, { bytes: pngBytes(300, 32, 32), type: "image/png" });
  // Held by the server, but the preview says it has none: never asked.
  pictures.set(`${message.id}/1/image`, { bytes: pngBytes(300, 32, 32), type: "image/png" });
  const asked = () =>
    setup.world.server.requests
      .filter((request) => /\/link-previews\/\d\//.test(request.path))
      .map((request) => request.path.replace(/^.*\/link-previews\//, ""));
  const pictureAddressOf = (position: number, picture: "image" | "icon", messageId = message.id) =>
    linkPreviewPictureUrl({
      accountId: ada.id,
      workspaceId: setup.engine,
      channelId: setup.general.id,
      messageId,
      position,
      picture,
    });
  return { setup, message, pictures, asked, pictureAddressOf };
};

describe("Link preview pictures through the app's scheme", () => {
  it.effect("serves a shown card's image and icon, each asked once, then from memory", () =>
    Effect.gen(function* () {
      const { setup, asked, pictureAddressOf } = previewWorld();
      const answers = yield* run(setup, () =>
        Effect.all(
          [
            askScheme(pictureAddressOf(0, "image")),
            askScheme(pictureAddressOf(0, "image")),
            askScheme(pictureAddressOf(0, "icon")),
          ],
          { concurrency: "unbounded" },
        ),
      );
      for (const answer of answers) {
        assert.strictEqual(answer.status, 200);
        assert.strictEqual(answer.headers.get("content-type"), "image/png");
        assert.strictEqual(answer.headers.get("x-content-type-options"), "nosniff");
        assert.strictEqual(answer.headers.get("cache-control"), "no-store");
      }
      assert.deepStrictEqual(bytesOf(answers[0]), Array.from(pngBytes(4000, 1200, 630)));
      assert.deepStrictEqual(asked().toSorted(), ["0/icon", "0/image"]);
    }),
  );

  it.effect(
    "refuses a picture the card does not have, a card still loading, a message not on screen, a bad address, and anything but a GET, without asking the server",
    () =>
      Effect.gen(function* () {
        const { setup, asked, pictureAddressOf } = previewWorld();
        const statuses = yield* run(setup, () =>
          Effect.gen(function* () {
            const addresses = [
              pictureAddressOf(1, "image"),
              pictureAddressOf(1, "icon"),
              pictureAddressOf(2, "image"),
              pictureAddressOf(0, "image", "00000000-0000-4000-8000-0000000000ff"),
              pictureAddressOf(0, "image").replace("/0/image", "/3/image"),
              pictureAddressOf(0, "image").replace("/0/image", "/0/video"),
              pictureAddressOf(0, "image").replace("/0/image", "/00/image"),
              pictureAddressOf(0, "image").replace(ada.id, "not an id"),
              pictureAddressOf(0, "image").replace(setup.general.id, "general"),
            ];
            const found: Array<number> = [];
            for (const address of addresses) {
              found.push((yield* askScheme(address)).status);
            }
            found.push((yield* askScheme(pictureAddressOf(0, "image"), { method: "POST" })).status);
            return found;
          }),
        );
        assert.deepStrictEqual(statuses, Array(10).fill(404));
        assert.deepStrictEqual(asked(), []);
      }),
  );

  it.effect(
    "refuses a picture too large to draw, one not an image, one whose type disagrees, and one too long, never kept, so Try again asks again",
    () =>
      Effect.gen(function* () {
        const { setup, message, pictures, asked, pictureAddressOf } = previewWorld();
        pictures.set(`${message.id}/0/image`, {
          bytes: pngBytes(4000, 4096, 4096),
          type: "image/png",
        });
        pictures.set(`${message.id}/0/icon`, {
          bytes: new TextEncoder().encode("<svg/>"),
          type: "image/png",
        });
        const statuses = yield* run(setup, () =>
          Effect.gen(function* () {
            const found: Array<number> = [];
            found.push((yield* askScheme(pictureAddressOf(0, "image"))).status);
            found.push((yield* askScheme(`${pictureAddressOf(0, "image")}?attempt=1`)).status);
            found.push((yield* askScheme(pictureAddressOf(0, "icon"))).status);
            pictures.set(`${message.id}/0/icon`, {
              bytes: pngBytes(300, 32, 32),
              type: "image/jpeg",
            });
            found.push((yield* askScheme(pictureAddressOf(0, "icon"))).status);
            pictures.set(`${message.id}/0/icon`, {
              bytes: pngBytes(300 * 1024, 32, 32),
              type: "image/png",
            });
            found.push((yield* askScheme(pictureAddressOf(0, "icon"))).status);
            pictures.delete(`${message.id}/0/icon`);
            found.push((yield* askScheme(pictureAddressOf(0, "icon"))).status);
            // Try again once the server has it.
            pictures.set(`${message.id}/0/icon`, {
              bytes: pngBytes(300, 32, 32),
              type: "image/png",
            });
            found.push((yield* askScheme(`${pictureAddressOf(0, "icon")}?attempt=2`)).status);
            return found;
          }),
        );
        assert.deepStrictEqual(statuses, [404, 404, 404, 404, 404, 404, 200]);
        assert.strictEqual(asked().length, 7);
        const logs = logged.join("\n");
        assert.notInclude(logs, "ledger.example");
        assert.notInclude(logs, "Daily Ledger");
        assert.notInclude(logs, message.id);
      }),
  );

  it.effect(
    "asks again once the message changed (its page read again), never from the older picture",
    () =>
      Effect.gen(function* () {
        const { setup, message, pictures, asked, pictureAddressOf } = previewWorld();
        const answers = yield* run(setup, () =>
          Effect.gen(function* () {
            const first = yield* askScheme(pictureAddressOf(0, "image"));
            pictures.set(`${message.id}/0/image`, {
              bytes: pngBytes(5000, 1200, 630),
              type: "image/png",
            });
            // The server read the page again: the message takes the next change.
            message.change = setup.messageRoutes.latestChangeOf(message.channelId) + 1;
            const key = {
              accountId: ada.id,
              workspaceId: setup.engine,
              channelId: setup.general.id,
            };
            yield* (yield* Messages).messagesChanged(key, message.change);
            yield* waitForMessages(
              (view) =>
                view.channel?.messages.find((candidate) => candidate.id === message.id)?.change ===
                message.change,
            );
            const second = yield* askScheme(pictureAddressOf(0, "image"));
            return [first, second] as const;
          }),
        );
        assert.deepStrictEqual(bytesOf(answers[0]), Array.from(pngBytes(4000, 1200, 630)));
        assert.deepStrictEqual(bytesOf(answers[1]), Array.from(pngBytes(5000, 1200, 630)));
        assert.deepStrictEqual(asked(), ["0/image", "0/image"]);
      }),
  );

  it.effect("waits for the connection: a picture the server could not answer is not kept", () =>
    Effect.gen(function* () {
      const { setup, asked, pictureAddressOf } = previewWorld();
      const statuses = yield* run(setup, () =>
        Effect.gen(function* () {
          setup.world.server.mode = "down";
          const down = (yield* askScheme(pictureAddressOf(0, "image"))).status;
          setup.world.server.mode = "up";
          const up = (yield* askScheme(`${pictureAddressOf(0, "image")}?attempt=1`)).status;
          return [down, up];
        }),
      );
      assert.deepStrictEqual(statuses, [503, 200]);
      assert.strictEqual(asked().length, 2);
    }),
  );
});

/** A message from Slack of Grace's in "general", with one Slack file left in Slack at position 0. */
const addSlackMessage = (
  setup: AdaWorld,
  file: {
    readonly name: string;
    readonly size: number | null;
    readonly state?: "copying" | "in-slack";
    readonly downloadable?: boolean;
  },
) => {
  const message = setup.messageRoutes.post(setup.general, grace, "");
  message.slackFiles = [
    {
      position: 0,
      name: file.name,
      size: file.size,
      state: file.state ?? "in-slack",
      link: null,
      downloadable: file.downloadable ?? true,
    },
  ];
  return message;
};

/**
 * The fake server's download of Slack files left in Slack: what a test
 * puts at `<messageId> <position>` answers; anything else is the one 404.
 */
const installSlackFileRoute = (setup: AdaWorld) => {
  const answers = new Map<string, () => Response | Promise<Response>>();
  const server = setup.world.server;
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match =
      /^\/api\/workspaces\/[^/]+\/channels\/[^/]+\/messages\/([^/]+)\/slack-files\/([^/]+)\/download$/.exec(
        url.pathname,
      );
    if (match === null) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    server.requests.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      headers,
      body: undefined,
    });
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    if (bearer === undefined || !server.sessions.has(bearer)) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    const answer = answers.get(`${decodeURIComponent(match[1] ?? "")} ${match[2]}`);
    return answer === undefined
      ? json(404, { _tag: "FileNotFound", message: "This file is not here." })
      : answer();
  };
  return answers;
};

/** The requests the fake server took for Slack files' downloads. */
const slackFileRequests = (setup: AdaWorld) =>
  setup.world.server.requests.filter((request) => request.path.includes("/slack-files/"));

/** The Slack file at position 0 of `message`, as the window names it. */
const slackPlaceOf = (setup: AdaWorld, message: FakeMessage) => ({
  accountId: ada.id,
  workspaceId: setup.engine,
  channelId: setup.general.id,
  messageId: message.id,
  position: 0,
});

/** Waits until the waiting for "general" holds three messages, then runs `use`. */
const runWithSlack = <A, E>(
  setup: AdaWorld,
  use: (
    files: MessageFiles["Service"],
  ) => Effect.Effect<
    A,
    E,
    | MessageFiles
    | SlackPictures
    | LinkPreviewPictures
    | WorkspaceIconPictures
    | DocMediaPictures
    | CustomEmoji
    | Messages
    | Accounts
    | Cache
    | Workspaces
  >,
) =>
  run(setup, (files) =>
    Effect.gen(function* () {
      yield* waitForMessages((view) => (view.channel?.messages.length ?? 0) >= 3);
      return yield* use(files);
    }),
  );

const octetStream = (bytes: Uint8Array, length: number | null = bytes.length) =>
  new Response(bytes.slice(), {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      ...(length === null ? {} : { "content-length": String(length) }),
    },
  });

describe("Downloads of Slack files left in Slack", () => {
  it.effect(
    "streams one through the server to the Downloads folder, quarantined, under a safe name, sized by its length",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const bytes = patternBytes(2 * 1024 * 1024 + 5);
        // Slack's word for the size was wrong; the server's length counts.
        const message = addSlackMessage(setup, { name: "../plans:2026.mov", size: 9 });
        const answers = installSlackFileRoute(setup);
        answers.set(`${message.id} 0`, () => octetStream(bytes));
        const view = yield* runWithSlack(setup, () =>
          Effect.gen(function* () {
            const handlers = yield* makeMessageFilesIpcHandlers;
            yield* handlers[IpcChannel.downloadSlackFile]({ place: slackPlaceOf(setup, message) });
            const done = yield* waitForFiles((current) =>
              current.slackDownloads.some((download) => download.status === "done"),
            );
            // Show in Finder shows that copy again.
            yield* handlers[IpcChannel.showDownloadedSlackFile]({
              accountId: ada.id,
              messageId: message.id,
              position: 0,
            });
            return done;
          }),
        );
        const saved = path.join(setup.downloads.folder, "plans_2026.mov");
        assert.deepStrictEqual(view.slackDownloads, [
          {
            accountId: ada.id,
            messageId: message.id,
            position: 0,
            status: "done",
            received: bytes.length,
            size: bytes.length,
            savedName: "plans_2026.mov",
          },
        ]);
        assert.isTrue(readFileSync(saved).equals(Buffer.from(bytes)));
        assert.deepStrictEqual(setup.downloads.shown, [saved, saved]);
        assert.strictEqual(setup.downloads.marked.length, 1);
        assert.notStrictEqual(setup.downloads.marked[0], saved);
        // Asked as the person, for the bytes as they are.
        const [request] = slackFileRequests(setup);
        assert.strictEqual(request?.headers["accept-encoding"], "identity");
        assert.strictEqual(request?.headers["authorization"], `Bearer ${setup.token}`);
        assert.notInclude(logged.join("\n"), "plans");
        assert.notInclude(logged.join("\n"), message.id);
        assertQuietLogs(setup);
      }),
  );

  it.effect(
    "takes Slack's word for the size when the length was dropped, and fails without either",
    () =>
      Effect.gen(function* () {
        const setup = adaWorld();
        const bytes = patternBytes(4000);
        const sized = addSlackMessage(setup, { name: "sized.bin", size: bytes.length });
        const unsized = addSlackMessage(setup, { name: "unsized.bin", size: null });
        const answers = installSlackFileRoute(setup);
        answers.set(`${sized.id} 0`, () => octetStream(bytes, null));
        answers.set(`${unsized.id} 0`, () => octetStream(bytes, null));
        const view = yield* run(setup, (files) =>
          Effect.gen(function* () {
            yield* waitForMessages((current) => (current.channel?.messages.length ?? 0) >= 4);
            yield* files.downloadSlackFile(slackPlaceOf(setup, sized));
            yield* files.downloadSlackFile(slackPlaceOf(setup, unsized));
            return yield* waitForFiles(
              (current) =>
                current.slackDownloads.length === 2 &&
                current.slackDownloads.every((download) => download.status !== "downloading"),
            );
          }),
        );
        const statusOf = (messageId: string) =>
          view.slackDownloads.find((download) => download.messageId === messageId)?.status;
        assert.strictEqual(statusOf(sized.id), "done");
        assert.strictEqual(statusOf(unsized.id), "failed");
        assert.deepStrictEqual(readdirSync(setup.downloads.folder), ["sized.bin"]);
      }),
  );

  it.effect("fails, saving nothing, when the bytes do not add up to the length", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const message = addSlackMessage(setup, { name: "short.bin", size: 100 });
      const answers = installSlackFileRoute(setup);
      answers.set(`${message.id} 0`, () => octetStream(patternBytes(60), 100));
      const view = yield* runWithSlack(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          return yield* waitForFiles((current) => current.slackDownloads[0]?.status === "failed");
        }),
      );
      assert.strictEqual(view.slackDownloads[0]?.status, "failed");
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), []);
    }),
  );

  it.effect("says gone, unreachable, try later or failed as the server answered", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const cases = [
        ["gone", () => json(404, { _tag: "FileNotFound", message: "Not here." })],
        [
          "unreachable",
          () => json(409, { _tag: "SlackFileUnreachable", message: "Nobody can reach it." }),
        ],
        [
          "later",
          () => json(429, { _tag: "SlackFileTryLater", message: "Wait.", retryAfterSeconds: 30 }),
        ],
        ["too-fast", () => json(429, { _tag: "DownloadingTooFast", message: "Too fast." })],
        ["failed", () => json(503, { _tag: "WorkspacesUnavailable", message: "Not now." })],
        // A proxy's 429 is not our server's.
        ["failed", () => new Response("Too many", { status: 429 })],
      ] as const;
      const answers = installSlackFileRoute(setup);
      const placed = cases.map(([status, answer], index) => {
        const message = addSlackMessage(setup, { name: `case ${index}.bin`, size: 10 });
        answers.set(`${message.id} 0`, answer);
        return { status, message };
      });
      const view = yield* run(setup, (files) =>
        Effect.gen(function* () {
          yield* waitForMessages(
            (current) => (current.channel?.messages.length ?? 0) >= 2 + placed.length,
          );
          for (const { message } of placed) {
            yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          }
          return yield* waitForFiles(
            (current) =>
              current.slackDownloads.length === placed.length &&
              current.slackDownloads.every((download) => download.status !== "downloading"),
          );
        }),
      );
      for (const { status, message } of placed) {
        const download = view.slackDownloads.find((each) => each.messageId === message.id);
        assert.strictEqual(download?.status, status);
        // Slack's wait reaches the window, for the card's words.
        assert.strictEqual(download?.retryAfterSeconds, status === "later" ? 30 : undefined);
      }
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), []);
    }),
  );

  it.effect("a refused token fails the download and has the account checked again", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const message = addSlackMessage(setup, { name: "token.bin", size: 10 });
      const answers = installSlackFileRoute(setup);
      answers.set(`${message.id} 0`, () => json(401, { _tag: "NotSignedIn", message: "No." }));
      const view = yield* runWithSlack(setup, (files) =>
        Effect.gen(function* () {
          const before = setup.world.server.requests.filter((request) =>
            request.path.endsWith("/api/me"),
          ).length;
          yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          yield* waitForFiles((current) => current.slackDownloads[0]?.status === "failed");
          yield* waitUntil(
            () =>
              setup.world.server.requests.filter((request) => request.path.endsWith("/api/me"))
                .length > before,
            "the account was checked again",
          );
          return yield* (yield* MessageFiles).view;
        }),
      );
      assert.strictEqual(view.slackDownloads[0]?.status, "failed");
    }),
  );

  it.effect("starts one download per file however often it is pressed", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const message = addSlackMessage(setup, { name: "once.bin", size: 10 });
      const answers = installSlackFileRoute(setup);
      const gate = Promise.withResolvers<void>();
      let reached = 0;
      answers.set(`${message.id} 0`, async () => {
        reached += 1;
        await gate.promise;
        return octetStream(patternBytes(10));
      });
      yield* runWithSlack(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          yield* waitUntil(() => reached === 1, "the download started");
          yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          yield* settleALot;
          gate.resolve();
          yield* waitForFiles((view) => view.slackDownloads[0]?.status === "done");
        }),
      );
      assert.strictEqual(slackFileRequests(setup).length, 1);
      assert.deepStrictEqual(readdirSync(setup.downloads.folder), ["once.bin"]);
    }),
  );

  it.effect("saves nothing for an account signed out while it was written", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const message = addSlackMessage(setup, { name: "out.bin", size: 10 });
      const answers = installSlackFileRoute(setup);
      answers.set(`${message.id} 0`, () => octetStream(patternBytes(10)));
      const gate = Promise.withResolvers<void>();
      setup.downloads.markGate = gate.promise;
      const leftover = () => readdirSync(setup.downloads.folder);
      yield* runWithSlack(setup, (files) =>
        Effect.gen(function* () {
          yield* files.downloadSlackFile(slackPlaceOf(setup, message));
          yield* waitUntil(() => leftover().length === 1, "the download was written");
          yield* settleALot;
          yield* (yield* Accounts).signOut(ada.id);
          yield* settleALot;
          gate.resolve();
          yield* waitUntil(() => leftover().length === 0, "the temporary file went");
          yield* settleALot;
        }),
      );
      assert.deepStrictEqual(leftover(), []);
      assert.deepStrictEqual(setup.downloads.shown, []);
    }),
  );

  it.effect("asks for nothing the window does not show with Download, or names badly", () =>
    Effect.gen(function* () {
      const setup = adaWorld();
      const copying = addSlackMessage(setup, { name: "copying.bin", size: 10, state: "copying" });
      const notDownloadable = addSlackMessage(setup, {
        name: "remote.bin",
        size: 10,
        downloadable: false,
      });
      const deleted = addSlackMessage(setup, { name: "deleted.bin", size: 10 });
      deleted.deletedAt = new Date().toISOString();
      const shown = addSlackMessage(setup, { name: "shown.bin", size: 10 });
      installSlackFileRoute(setup);
      const view = yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitForMessages((current) => (current.channel?.messages.length ?? 0) >= 5);
          const handlers = yield* makeMessageFilesIpcHandlers;
          for (const message of [copying, notDownloadable, deleted]) {
            yield* handlers[IpcChannel.downloadSlackFile]({ place: slackPlaceOf(setup, message) });
          }
          // A position the message has not, and places that do not decode.
          const place = slackPlaceOf(setup, shown);
          for (const bad of [
            { ...place, position: 1 },
            { ...place, position: 10 },
            { ...place, position: 1.5 },
            { ...place, position: "0" },
            { ...place, messageId: "../x" },
            { ...place, accountId: "" },
          ]) {
            yield* handlers[IpcChannel.downloadSlackFile]({ place: bad });
          }
          yield* handlers[IpcChannel.downloadSlackFile]({});
          yield* handlers[IpcChannel.showDownloadedSlackFile]({
            accountId: ada.id,
            messageId: shown.id,
            position: -1,
          });
          yield* settleALot;
          return yield* (yield* MessageFiles).view;
        }),
      );
      assert.deepStrictEqual(view.slackDownloads, []);
      assert.deepStrictEqual(slackFileRequests(setup), []);
      assert.deepStrictEqual(setup.downloads.shown, []);
    }),
  );
});

/** The first bytes of an MP4 (an ISO `ftyp` box), then `size` bytes in all. */
const mp4Bytes = (size: number) => {
  const bytes = patternBytes(size);
  bytes.set([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), 0, 0, 2, 0]);
  bytes.set(new TextEncoder().encode("isommp42"), 16);
  return bytes;
};

/** The first bytes of an MP3 (an ID3v2 tag), then `size` bytes in all. */
const mp3Bytes = (size: number) => {
  const bytes = patternBytes(size);
  bytes.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
  return bytes;
};

/** Grace's message with a video (and a poster) and one with a sound, besides Ada's world. */
const withMedia = () => {
  const setup = adaWorld();
  const clipMessage = setup.messageRoutes.post(setup.general, grace, "The engine running");
  const clipBytes = mp4Bytes(600_000);
  const posterBytes = pngBytes(500);
  const clip = setup.files.sendFile(clipMessage, {
    name: "engine.mp4",
    bytes: clipBytes,
    preview: posterBytes,
    width: 1280,
    height: 720,
    durationMillis: 12_000,
  });
  const soundMessage = setup.messageRoutes.post(setup.general, grace, "The engine's hum");
  const soundBytes = mp3Bytes(200_000);
  const sound = setup.files.sendFile(soundMessage, {
    name: "hum.mp3",
    bytes: soundBytes,
    durationMillis: 61_000,
  });
  return {
    setup,
    clip,
    clipBytes,
    posterBytes,
    clipPlace: setup.placeOf(clipMessage, clip.id),
    sound,
    soundBytes,
    soundPlace: setup.placeOf(soundMessage, sound.id),
  };
};

describe("Videos and sounds through the app's scheme", () => {
  it.effect("passes the player's range through, with the video's own type", () =>
    Effect.gen(function* () {
      const media = withMedia();
      const { setup } = media;
      const [ranged, whole] = yield* run(setup, () =>
        Effect.all(
          [
            askScheme(messageMediaUrl(media.clipPlace), { range: "bytes=100-4195" }),
            askScheme(messageMediaUrl(media.clipPlace)),
          ],
          { concurrency: 1 },
        ),
      );
      assert.strictEqual(ranged.status, 206);
      assert.strictEqual(ranged.headers.get("content-type"), "video/mp4");
      assert.strictEqual(ranged.headers.get("content-range"), "bytes 100-4195/600000");
      assert.strictEqual(ranged.headers.get("content-length"), "4096");
      assert.strictEqual(ranged.headers.get("accept-ranges"), "bytes");
      assert.strictEqual(ranged.headers.get("x-content-type-options"), "nosniff");
      assert.strictEqual(ranged.headers.get("cache-control"), "no-store");
      assert.deepStrictEqual(bytesOf(ranged), Array.from(media.clipBytes.slice(100, 4196)));
      assert.strictEqual(whole.status, 200);
      assert.strictEqual(whole.headers.get("content-length"), "600000");
      assert.strictEqual(whole.headers.get("accept-ranges"), "bytes");
      assert.deepStrictEqual(bytesOf(whole), Array.from(media.clipBytes));
      const asked = fileRequests(setup, "GET", `/files/${media.clip.id}`);
      assert.deepStrictEqual(
        asked.map((request) => request.headers["range"]),
        ["bytes=100-4195", undefined],
      );
      assertQuietLogs(setup);
    }),
  );

  it.effect("plays a sound from an open-ended range, and refuses one past its end", () =>
    Effect.gen(function* () {
      const media = withMedia();
      const { setup } = media;
      const [tail, past] = yield* run(setup, () =>
        Effect.all(
          [
            askScheme(messageMediaUrl(media.soundPlace), { range: "bytes=199000-" }),
            askScheme(messageMediaUrl(media.soundPlace), { range: "bytes=200000-" }),
          ],
          { concurrency: 1 },
        ),
      );
      assert.strictEqual(tail.status, 206);
      assert.strictEqual(tail.headers.get("content-type"), "audio/mpeg");
      assert.strictEqual(tail.headers.get("content-range"), "bytes 199000-199999/200000");
      assert.deepStrictEqual(bytesOf(tail), Array.from(media.soundBytes.slice(199_000)));
      assert.strictEqual(past.status, 416);
      assert.strictEqual(past.headers.get("content-range"), "bytes */200000");
      // The range past the end never reached the server.
      assert.strictEqual(fileRequests(setup, "GET", `/files/${media.sound.id}`).length, 1);
    }),
  );

  it.effect(
    "fetches nothing before the player asks, and serves a video's poster as its preview",
    () =>
      Effect.gen(function* () {
        const media = withMedia();
        const { setup } = media;
        const poster = yield* run(setup, () =>
          Effect.gen(function* () {
            yield* settleALot;
            assert.strictEqual(fileRequests(setup, "GET", `/files/${media.clip.id}`).length, 0);
            assert.strictEqual(fileRequests(setup, "GET", `/files/${media.sound.id}`).length, 0);
            return yield* askScheme(messageFileUrl(media.clipPlace, "preview"));
          }),
        );
        assert.strictEqual(poster.status, 200);
        assert.strictEqual(poster.headers.get("content-type"), "image/png");
        assert.deepStrictEqual(bytesOf(poster), Array.from(media.posterBytes));
        // Only the poster: the video itself is never fetched for it.
        assert.strictEqual(fileRequests(setup, "GET", `/files/${media.clip.id}`).length, 0);
      }),
  );

  it.effect("never plays a file that is no video or sound, nor shows a video whole", () =>
    Effect.gen(function* () {
      const media = withMedia();
      const { setup } = media;
      const answers = yield* run(setup, () =>
        Effect.all(
          [
            askScheme(messageMediaUrl(setup.reportPlace)),
            askScheme(messageMediaUrl(setup.photoPlace)),
            askScheme(messageFileUrl(media.clipPlace, "image")),
            askScheme(messageFileUrl(media.soundPlace, "preview")),
            askScheme(messageMediaUrl(media.clipPlace), { method: "POST" }),
          ],
          { concurrency: 1 },
        ),
      );
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        [404, 404, 404, 404, 404],
      );
      assert.strictEqual(fileRequests(setup, "GET", `/files/${setup.report.id}`).length, 0);
      assert.strictEqual(fileRequests(setup, "GET", `/files/${media.clip.id}`).length, 0);
    }),
  );

  it.effect(
    "marks a video it served whole unplayable when the player fails, never one the connection failed",
    () =>
      Effect.gen(function* () {
        const media = withMedia();
        const { setup } = media;
        const [afterUnreachable, afterServed] = yield* run(setup, () =>
          Effect.gen(function* () {
            const handlers = yield* makeMessageFilesIpcHandlers;
            const failed = (fileId: string) =>
              handlers[IpcChannel.mediaPlayFailed]({ accountId: ada.id, fileId });
            // Never asked of the server: the player failing says nothing of the file.
            const unasked = yield* failed(media.sound.id);
            assert.deepStrictEqual(unasked.unplayable, []);
            // The connection failed the play.
            setup.files.faults.push({
              method: "GET",
              pathEnd: media.clip.id,
              answer: { status: 503, body: { _tag: "Unavailable", message: "Not now." } },
            });
            assert.strictEqual((yield* askScheme(messageMediaUrl(media.clipPlace))).status, 503);
            const unreachable = yield* failed(media.clip.id);
            // Served whole: Chromium could not play what it got.
            const served = yield* askScheme(messageMediaUrl(media.clipPlace));
            assert.strictEqual(served.status, 200);
            bytesOf(served);
            // A bad id changes nothing.
            yield* handlers[IpcChannel.mediaPlayFailed]({ accountId: ada.id, fileId: "nope" });
            return [unreachable, yield* failed(media.clip.id)] as const;
          }),
        );
        assert.deepStrictEqual(afterUnreachable.unplayable, []);
        assert.deepStrictEqual(afterServed.unplayable, [
          { accountId: ada.id, fileId: media.clip.id },
        ]);
        assert.deepStrictEqual(setup.views.at(-1)?.unplayable, afterServed.unplayable);
      }),
  );

  it.effect("refuses an answer of another kind than the message says", () =>
    Effect.gen(function* () {
      const media = withMedia();
      const { setup } = media;
      // The server holds something else under the video's id now.
      const upload = setup.files.uploads.find((candidate) => candidate.id === media.clip.id);
      if (upload === undefined) throw new Error("No upload");
      upload.media = "webm";
      const answer = yield* run(setup, () => askScheme(messageMediaUrl(media.clipPlace)));
      assert.strictEqual(answer.status, 404);
    }),
  );
});

/** The first bytes of a PDF (its `%PDF-1.7` header), then `size` bytes in all. */
const pdfBytes = (size: number) => {
  const bytes = patternBytes(size);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  return bytes;
};

/** Grace's message with a PDF of three pages (and a picture of its first page), besides Ada's world. */
const withPdf = () => {
  const setup = adaWorld();
  const message = setup.messageRoutes.post(setup.general, grace, "The quarterly report");
  const bytes = pdfBytes(300_000);
  const pdf = setup.files.sendFile(message, {
    name: "q3-report.pdf",
    bytes,
    preview: pngBytes(400),
    width: 816,
    height: 1056,
    pages: 3,
  });
  return { setup, pdf, bytes, place: setup.placeOf(message, pdf.id), message };
};

describe("A PDF's bytes for the reader", () => {
  it.effect("hands over a held PDF's bytes whole, read as media, and nothing else", () =>
    Effect.gen(function* () {
      const { setup, pdf, bytes, place } = withPdf();
      const [answer, notPdf, notHeld, messageNotHeld] = yield* run(setup, (files) =>
        Effect.all(
          [
            files.readPdf(place),
            files.readPdf(setup.reportPlace),
            files.readPdf({ ...place, fileId: crypto.randomUUID() }),
            files.readPdf({ ...place, messageId: crypto.randomUUID() }),
          ],
          { concurrency: 1 },
        ),
      );
      assert.strictEqual(answer.status, "ok");
      assert.deepStrictEqual(
        answer.status === "ok" ? Array.from(answer.bytes) : [],
        Array.from(bytes),
      );
      // A file that is no PDF, or one no message on screen holds, is never
      // asked for; only the server's 404 says gone.
      assert.strictEqual(notPdf.status, "unavailable");
      assert.strictEqual(notHeld.status, "unavailable");
      assert.strictEqual(messageNotHeld.status, "unavailable");
      assert.strictEqual(fileRequests(setup, "GET", `/files/${setup.report.id}`).length, 0);
      assert.strictEqual(fileRequests(setup, "GET", `/files/${pdf.id}`).length, 1);
      assertQuietLogs(setup);
      assert.notInclude(logged.join("\n"), pdf.name);
      assert.notInclude(logged.join("\n"), pdf.id);
    }),
  );

  it.effect("never reads a PDF too large for the reader to hold: it is a plain card", () =>
    Effect.gen(function* () {
      const { setup, pdf, place, message } = withPdf();
      message.files = [{ ...pdf, size: mediaSourceMaxSize + 1 }];
      const answer = yield* run(setup, (files) => files.readPdf(place));
      assert.strictEqual(answer.status, "unavailable");
      assert.strictEqual(fileRequests(setup, "GET", `/files/${pdf.id}`).length, 0);
    }),
  );

  it.effect("answers a PDF the server no longer has as gone, and remembers it for the run", () =>
    Effect.gen(function* () {
      const { setup, pdf, place } = withPdf();
      setup.files.faults.push({
        method: "GET",
        pathEnd: pdf.id,
        answer: { status: 404, body: { _tag: "FileNotFound", message: "No such file." } },
      });
      const [first, again] = yield* run(setup, (files) =>
        Effect.all([files.readPdf(place), files.readPdf(place)], { concurrency: 1 }),
      );
      assert.strictEqual(first.status, "gone");
      assert.strictEqual(again.status, "gone");
      assert.strictEqual(fileRequests(setup, "GET", `/files/${pdf.id}`).length, 1);
      assert.deepStrictEqual(setup.views.at(-1)?.unavailable, [
        { accountId: ada.id, fileId: pdf.id },
      ]);
    }),
  );

  it.effect("answers a failed connection or a short answer as unavailable, marking nothing", () =>
    Effect.gen(function* () {
      const { setup, pdf, place } = withPdf();
      setup.files.faults.push(
        { method: "GET", pathEnd: pdf.id, answer: "network" },
        { method: "GET", pathEnd: pdf.id, answer: "cut" },
      );
      const answers = yield* run(setup, (files) =>
        Effect.all([files.readPdf(place), files.readPdf(place), files.readPdf(place)], {
          concurrency: 1,
        }),
      );
      assert.deepStrictEqual(
        answers.map((answer) => answer.status),
        ["unavailable", "unavailable", "ok"],
      );
      assert.deepStrictEqual(setup.views.at(-1)?.unavailable ?? [], []);
      assert.deepStrictEqual(setup.views.at(-1)?.unopenable ?? [], []);
    }),
  );

  it.effect("refuses the token for files on a 401, by the rule of token doubts", () =>
    Effect.gen(function* () {
      const { setup, pdf, place } = withPdf();
      yield* run(setup, (files) =>
        Effect.gen(function* () {
          const checks = holdChecks(setup);
          setup.files.faults.push({ method: "GET", pathEnd: pdf.id, answer: refusedForFiles });
          assert.strictEqual((yield* files.readPdf(place)).status, "unavailable");
          yield* waitUntil(() => checks.asked() === 1, "the token was checked");
          // Not used again by itself while it is checked.
          assert.strictEqual((yield* files.readPdf(place)).status, "unavailable");
          assert.strictEqual(fileRequests(setup, "GET", `/files/${pdf.id}`).length, 1);
          yield* confirm(checks, 0);
          assert.strictEqual((yield* files.readPdf(place)).status, "ok");
        }),
      );
    }),
  );

  it.effect("marks a PDF unopenable only once it handed the reader its bytes whole", () =>
    Effect.gen(function* () {
      const { setup, pdf, place } = withPdf();
      const [before, after, other] = yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeMessageFilesIpcHandlers;
          const failed = (fileId: string, reason: "locked" | "broken") =>
            handlers[IpcChannel.pdfOpenFailed]({ accountId: ada.id, fileId, reason });
          // Never handed: the reader failing says nothing of the file.
          const unhanded = yield* failed(pdf.id, "locked");
          const read = yield* handlers[IpcChannel.readMessagePdf]({ place });
          assert.strictEqual(read.status, "ok");
          const handed = yield* failed(pdf.id, "locked");
          // A bad reason or id changes nothing.
          const bad = yield* handlers[IpcChannel.pdfOpenFailed]({
            accountId: ada.id,
            fileId: pdf.id,
            reason: "sad",
          });
          return [unhanded, handed, bad] as const;
        }),
      );
      assert.deepStrictEqual(before.unopenable, []);
      assert.deepStrictEqual(after.unopenable, [
        { accountId: ada.id, fileId: pdf.id, reason: "locked" },
      ]);
      assert.deepStrictEqual(other.unopenable, after.unopenable);
      assert.strictEqual(fileStateOf(setup.views.at(-1), ada.id, pdf.id).unopenable, "locked");
    }),
  );

  it.effect("answers a place the window made up as unavailable, asking nothing", () =>
    Effect.gen(function* () {
      const { setup, pdf } = withPdf();
      const answer = yield* run(setup, () =>
        Effect.gen(function* () {
          const handlers = yield* makeMessageFilesIpcHandlers;
          return yield* handlers[IpcChannel.readMessagePdf]({ place: { fileId: "nope" } });
        }),
      );
      assert.strictEqual(answer.status, "unavailable");
      assert.strictEqual(fileRequests(setup, "GET", `/files/${pdf.id}`).length, 0);
    }),
  );
});

/** Ada's world with her doc "Bay plan" holding an image, and a listed page with both pictures. */
const docPictureWorld = () => {
  const setup = adaWorld();
  const docs = installDocRoutes(setup.world.server);
  const doc = docs.addDoc(setup.engine, ada, "Bay plan");
  const imageId = "40000000-0000-4000-8000-000000000001";
  const pageId = "60000000-0000-4000-8000-000000000001";
  const imageBytes = pngBytes(5000, 1600, 1200);
  docs.images.set(imageId, { docId: doc.id, bytes: imageBytes, type: "image/png" });
  docs.previews.set(doc.id, [
    { pageId, url: "https://kestrel.example.com/", state: "ready", hasImage: true, hasIcon: true },
  ]);
  docs.previewPictures.set(`${pageId}/image`, {
    bytes: pngBytes(3000, 1200, 630),
    type: "image/png",
  });
  docs.previewPictures.set(`${pageId}/icon`, { bytes: pngBytes(300, 32, 32), type: "image/png" });
  const imageAddress = (id = imageId) =>
    docImageUrl({ accountId: ada.id, workspaceId: setup.engine, docId: doc.id, imageId: id });
  const pictureAddress = (picture: "image" | "icon", page = pageId) =>
    docLinkPreviewPictureUrl({
      accountId: ada.id,
      workspaceId: setup.engine,
      docId: doc.id,
      pageId: page,
      picture,
    });
  const asked = () =>
    setup.world.server.requests
      .filter((request) => request.path.includes(`/docs/${doc.id}/`))
      .map((request) => request.path.replace(/^.*\/docs\/[^/]+\//, ""));
  return { setup, docs, doc, imageId, pageId, imageBytes, imageAddress, pictureAddress, asked };
};

describe("Doc pictures through the app's scheme", () => {
  it.effect(
    "serves a doc's image and its preview's pictures with the account's token, once each",
    () =>
      Effect.gen(function* () {
        const world = docPictureWorld();
        const answers = yield* run(world.setup, () =>
          Effect.all(
            [
              askScheme(world.imageAddress()),
              askScheme(world.imageAddress()),
              askScheme(world.pictureAddress("image")),
              askScheme(world.pictureAddress("icon")),
            ],
            { concurrency: "unbounded" },
          ),
        );
        for (const answer of answers) {
          assert.strictEqual(answer.status, 200);
          assert.strictEqual(answer.headers.get("content-type"), "image/png");
          assert.strictEqual(answer.headers.get("x-content-type-options"), "nosniff");
          assert.strictEqual(answer.headers.get("cache-control"), "no-store");
          assert.strictEqual(
            answer.headers.get("content-security-policy"),
            "default-src 'none'; sandbox",
          );
        }
        assert.deepStrictEqual(bytesOf(answers[0]), Array.from(world.imageBytes));
        assert.strictEqual(
          answers[0]?.headers.get("content-length"),
          String(world.imageBytes.length),
        );
        assert.deepStrictEqual(world.asked().toSorted(), [
          `images/${world.imageId}`,
          `link-previews/${world.pageId}/icon`,
          `link-previews/${world.pageId}/image`,
        ]);
        const authorizations = world.setup.world.server.requests
          .filter((request) => request.path.includes(`/docs/${world.doc.id}/`))
          .map((request) => request.headers["authorization"]);
        assert.isTrue(authorizations.every((value) => value === `Bearer ${world.setup.token}`));
        // Nothing about the doc's ids, the token or the server reaches a log line.
        const logs = logged.join("\n");
        assert.notInclude(logs, world.imageId);
        assert.notInclude(logs, world.setup.token);
      }),
  );

  it.effect(
    "answers 404 for one the server has not, never kept, so a Try again's ?attempt= asks again",
    () =>
      Effect.gen(function* () {
        const world = docPictureWorld();
        const missing = "40000000-0000-4000-8000-0000000000ff";
        const statuses = yield* run(world.setup, () =>
          Effect.gen(function* () {
            const found: Array<number> = [];
            found.push((yield* askScheme(world.imageAddress(missing))).status);
            found.push((yield* askScheme(`${world.imageAddress(missing)}?attempt=2`)).status);
            world.docs.images.set(missing, {
              docId: world.doc.id,
              bytes: pngBytes(400, 10, 10),
              type: "image/png",
            });
            found.push((yield* askScheme(`${world.imageAddress(missing)}?attempt=3`)).status);
            // Of another doc: the server's one 404.
            const other = world.docs.addDoc(world.setup.engine, ada, "Other");
            found.push(
              (yield* askScheme(
                docImageUrl({
                  accountId: ada.id,
                  workspaceId: world.setup.engine,
                  docId: other.id,
                  imageId: world.imageId,
                }),
              )).status,
            );
            // Not listed on the doc, or a picture the page has not.
            found.push(
              (yield* askScheme(
                world.pictureAddress("image", "60000000-0000-4000-8000-0000000000ff"),
              )).status,
            );
            world.docs.previewPictures.delete(`${world.pageId}/icon`);
            found.push((yield* askScheme(world.pictureAddress("icon"))).status);
            return found;
          }),
        );
        assert.deepStrictEqual(statuses, [404, 404, 200, 404, 404, 404]);
        assert.strictEqual(
          world.asked().filter((each) => each === `images/40000000-0000-4000-8000-0000000000ff`)
            .length,
          3,
        );
      }),
  );

  it.effect("answers 503 while the server is down, and serves once it is back", () =>
    Effect.gen(function* () {
      const world = docPictureWorld();
      const statuses = yield* run(world.setup, () =>
        Effect.gen(function* () {
          world.setup.world.server.mode = "down";
          const down = (yield* askScheme(world.imageAddress())).status;
          const pictureDown = (yield* askScheme(world.pictureAddress("icon"))).status;
          world.setup.world.server.mode = "up";
          const back = (yield* askScheme(`${world.imageAddress()}?attempt=2`)).status;
          return [down, pictureDown, back];
        }),
      );
      assert.deepStrictEqual(statuses, [503, 503, 200]);
    }),
  );

  it.effect(
    "refuses bytes not of an image, or past a doc image's size, and any other address, query or method, asking nothing",
    () =>
      Effect.gen(function* () {
        const world = docPictureWorld();
        world.docs.previewPictures.set(`${world.pageId}/icon`, {
          bytes: new TextEncoder().encode("<svg/>"),
          type: "image/png",
        });
        world.docs.previewPictures.set(`${world.pageId}/image`, {
          bytes: pngBytes(3000, 4096, 4096),
          type: "image/png",
        });
        const statuses = yield* run(world.setup, () =>
          Effect.gen(function* () {
            const refusedFirst: Array<number> = [];
            refusedFirst.push((yield* askScheme(world.pictureAddress("icon"))).status);
            refusedFirst.push((yield* askScheme(world.pictureAddress("image"))).status);
            const before = world.asked().length;
            const addresses = [
              `${world.imageAddress()}?attempt=0`,
              `${world.imageAddress()}?attempt=2&x=1`,
              `${world.imageAddress()}?other=1`,
              `${world.imageAddress()}#x`,
              `${world.imageAddress()}/extra`,
              world.imageAddress().replace(world.imageId, "not-a-uuid"),
              world.imageAddress().replace(ada.id, "not an id"),
              world.pictureAddress("image").replace("/image", "/poster"),
              `${world.pictureAddress("icon")}?attempt=x`,
            ];
            const quiet: Array<number> = [];
            for (const address of addresses) {
              quiet.push((yield* askScheme(address)).status);
            }
            quiet.push((yield* askScheme(world.imageAddress(), { method: "POST" })).status);
            quiet.push((yield* askScheme(world.pictureAddress("icon"), { method: "PUT" })).status);
            return { refusedFirst, quiet, askedMeanwhile: world.asked().length - before };
          }),
        );
        assert.deepStrictEqual(statuses.refusedFirst, [404, 404]);
        assert.deepStrictEqual(statuses.quiet, Array(11).fill(404));
        assert.strictEqual(statuses.askedMeanwhile, 0);
      }),
  );
});
