import { assert, describe, it } from "@effect/vitest";
import {
  type AttachmentsView,
  type DraftAttachmentsView,
  type DraftPlace,
  filePieceSize,
  maxFileSize,
  maxOpenUploads,
  SendMessageRequest,
  storeMinPieceSize,
  unsentUploadsRemovePath,
  type WorkspacesView,
} from "@zeke/shared";
import { mediaSourceMaxSize } from "@zeke/shared/messageFileRules";
import { Effect, Fiber, Logger, Schema } from "effect";
import { TestClock } from "effect/testing";
import { chmodSync, mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import {
  lostStartRemovalGapMillis,
  previewWaitMillis,
  tooManyUploadsPause,
  unsentRemovalMaxCalls,
  uploadRefreshAgeMillis,
  uploadRefreshCheckMillis,
} from "../src/main/attachments/attachmentLists.ts";
import {
  needsAddingAgainSentence,
  uploadFailedSentence,
} from "../src/main/attachments/uploadFailures.ts";
import { Attachments } from "../src/main/attachments/Attachments.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import type { Channels } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { firstSendRetryPause, problemSentences } from "../src/main/messages/sendQueue.ts";
import type { Unread } from "../src/main/unread/Unread.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  waitForView,
} from "./accountsFakes.ts";
import {
  attachmentsLayer,
  installFileRoutes,
  makeAttachmentsListener,
  makeFakeChooser,
  makeFileFolder,
  patternBytes,
  pngBytes,
  removeFileFolders,
  testInstallationId,
  waitForAttachments,
  writeTestFile,
} from "./attachmentsFakes.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  answerSendsWith,
  installMessageRoutes,
  makeMessagesWorld,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Files attached in the message boxes (`attachments/`), with the fake
 * server's file routes (`attachmentsFakes.ts`, the real server's rules),
 * a fake file chooser, real files in a temporary folder, and a real local
 * cache: a file uploads as soon as it is attached, a piece at a time; the
 * limits; removing, retrying, waiting for the connection and for the
 * server's limit; the window's preview; sending with files, while they
 * upload too, and offline; what the server no longer holds; and that no
 * log line names a file, a path or an id.
 */

type Services =
  Attachments | Messages | Unread | Channels | Members | Workspaces | Accounts | Cache;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

/** Ada, signed in here, owns the Analytical Engine with Grace; "general" is on screen. */
const adaWorld = () => {
  const world = makeWorld({ cache: Cache.layer({ folder: makeCacheFolder() }) });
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
  const draft: DraftPlace = {
    accountId: ada.id,
    workspaceId: engine,
    channelId: general.id,
    parentMessageId: null,
  };
  const views = makeAttachmentsListener();
  const chooser = makeFakeChooser();
  const folder = makeFileFolder();
  return {
    world,
    routes,
    messageRoutes,
    files,
    token,
    engine,
    general,
    draft,
    views,
    chooser,
    folder,
  };
};

type AdaWorld = ReturnType<typeof adaWorld>;

/** Every line logged, to check none names a file, a path or an id. */
const logged: Array<string> = [];
const captureLogs = Logger.layer([
  Logger.make((options) => {
    logged.push(JSON.stringify(Logger.formatStructured.log(options)));
  }),
]);

/** Runs `use` once start-up has settled. */
const run = <A, E>(
  setup: AdaWorld,
  use: (
    attachments: Attachments["Service"],
    messages: Messages["Service"],
  ) => Effect.Effect<A, E, Services>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForChannels((view) => view.workspace?.status === "loaded");
    yield* waitForMessages((view) => view.channel?.status === "loaded");
    return yield* use(yield* Attachments, yield* Messages);
  }).pipe(
    Effect.provide([
      attachmentsLayer(
        setup.world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
        setup.views,
        setup.chooser,
      ),
      captureLogs,
    ]),
  );

/** The draft of `place` in `view`, if it holds something. */
const draftIn = (view: AttachmentsView, place: DraftPlace): DraftAttachmentsView | undefined =>
  view.drafts.find(
    (candidate) =>
      candidate.draft.channelId === place.channelId &&
      candidate.draft.parentMessageId === place.parentMessageId,
  );

/** The statuses of the draft's attachments, in order. */
const statusesIn = (view: AttachmentsView, place: DraftPlace) =>
  draftIn(view, place)?.attachments.map((attachment) => attachment.status) ?? [];

/** Waits until every attachment of the draft is `status`. */
const waitForAll = (place: DraftPlace, status: string, count?: number) =>
  waitForAttachments((view) => {
    const statuses = statusesIn(view, place);
    return (
      statuses.length > 0 &&
      (count === undefined || statuses.length === count) &&
      statuses.every((one) => one === status)
    );
  });

/** The file requests of `method` whose path ends with `pathEnd`. */
const fileRequests = (setup: AdaWorld, method: string, pathEnd: string) =>
  setup.world.server.requests.filter(
    (request) =>
      request.method === method &&
      request.path.includes("/files") &&
      request.path.endsWith(pathEnd),
  );

const decodeSendBody = Schema.decodeUnknownSync(Schema.fromJsonString(SendMessageRequest));

/** The bodies of the message sends, as JSON. */
const sendBodies = (setup: AdaWorld) =>
  setup.world.server.requests
    .filter(
      (request) => request.method === "POST" && request.path.split("?")[0]?.endsWith("/messages"),
    )
    .map((request) => decodeSendBody(request.body ?? "{}"));

/** Lets background work run, without moving the clock. */
const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});

/**
 * A gate the fake server waits on before answering a matching file
 * request; `whenReached` settles once the first such request waits there.
 */
const gateOn = (setup: AdaWorld, method: string, pathEnd: string) => {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  setup.files.watchers.push(async (requestMethod, requestPath) => {
    if (requestMethod === method && requestPath.endsWith(pathEnd)) {
      reached.resolve();
      await gate.promise;
    }
  });
  return { open: () => gate.resolve(), whenReached: Effect.promise(() => reached.promise) };
};

afterEach(() => {
  removeCacheFolders();
  removeFileFolders();
  logged.length = 0;
});

describe("attaching a file", () => {
  it.effect("uploads a file chosen in the chooser at once, and sends it with the message", () => {
    const world = adaWorld();
    const bytes = patternBytes(1000);
    world.chooser.next = [writeTestFile(world.folder, "notes.txt", bytes)];
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.chooseFiles(world.draft);
        assert.strictEqual(world.chooser.opened, 1);
        const ready = yield* waitForAll(world.draft, "ready", 1);
        const [attachment] = draftIn(ready, world.draft)?.attachments ?? [];
        assert.deepInclude(attachment, {
          name: "notes.txt",
          size: 1000,
          kind: null,
          uploadedBytes: 1000,
          problem: null,
        });
        const [upload] = world.files.uploads;
        assert.deepStrictEqual(
          upload === undefined ? undefined : world.files.bytesOf(upload),
          bytes,
        );
        assert.strictEqual(upload?.status, "ready");

        const sent = yield* attachments.send(
          world.draft,
          "Here are the notes",
          [attachment?.id ?? ""],
          false,
        );
        assert.strictEqual(sent.outcome, "queued");
        // The tray empties; the message carries the file.
        assert.isUndefined(draftIn(yield* attachments.view, world.draft));
        const view = yield* waitForMessages((messagesView) =>
          (messagesView.channel?.messages ?? []).some(
            (message) => message.text === "Here are the notes",
          ),
        );
        const saved = view.channel?.messages.find(
          (message) => message.text === "Here are the notes",
        );
        assert.deepStrictEqual(
          saved?.files?.map((file) => [file.name, file.size, file.id]),
          [["notes.txt", 1000, upload?.id]],
        );
        assert.deepStrictEqual(sendBodies(world).at(-1)?.fileIds, [upload?.id ?? ""]);
      }),
    );
  });

  it.effect(
    "uploads several files in order, a piece at a time, one of exactly 8 MiB and others of several pieces",
    () => {
      const world = adaWorld();
      const sizes = [filePieceSize, filePieceSize + 1, 2 * filePieceSize + 5, 10];
      const contents = sizes.map((size, index) => patternBytes(size, index));
      const paths = contents.map((bytes, index) =>
        writeTestFile(world.folder, `file-${index}.bin`, bytes),
      );
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(
            world.draft,
            paths.map((filePath) => ({ kind: "path", path: filePath })),
          );
          const ready = yield* waitForAll(world.draft, "ready", 4);
          assert.deepStrictEqual(
            draftIn(ready, world.draft)?.attachments.map((attachment) => attachment.name),
            ["file-0.bin", "file-1.bin", "file-2.bin", "file-3.bin"],
          );
          for (const [index, size] of sizes.entries()) {
            const upload = world.files.uploads.find(
              (candidate) => candidate.name === `file-${index}.bin`,
            );
            assert.strictEqual(upload?.size, size);
            assert.deepStrictEqual(
              upload === undefined ? undefined : world.files.bytesOf(upload),
              contents[index],
            );
          }
          // Each piece once: 1 + 2 + 3 + 1.
          assert.strictEqual(
            fileRequests(world, "PUT", "").filter((request) => request.path.includes("/pieces/"))
              .length,
            7,
          );
        }),
      );
    },
  );

  it.effect(
    "keeps a file over the limit in the tray, never uploaded, blocking Send until removed",
    () => {
      const world = adaWorld();
      const large = path.join(world.folder, "film.mov");
      writeFileSync(large, "");
      truncateSync(large, 1_400_000_000);
      const small = writeTestFile(world.folder, "small.txt", patternBytes(10));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [
            { kind: "path", path: large },
            { kind: "path", path: small },
          ]);
          const view = yield* waitForAttachments(
            (current) => statusesIn(current, world.draft)[1] === "ready",
          );
          const draft = draftIn(view, world.draft);
          assert.deepInclude(draft?.attachments[0], {
            status: "too-large",
            problem: "1.4 GB. The most is 1 GB.",
            uploadedBytes: 0,
          });
          assert.isFalse(draft?.canSend);
          assert.isFalse(world.files.uploads.some((upload) => upload.name === "film.mov"));
          const ids = draft?.attachments.map((attachment) => attachment.id) ?? [];
          const refused = yield* attachments.send(world.draft, "", ids, false);
          assert.strictEqual(refused.outcome, "has-problems");
          yield* attachments.remove(world.draft, ids[0] ?? "");
          assert.isTrue(draftIn(yield* attachments.view, world.draft)?.canSend);
          assert.strictEqual(maxFileSize, 1024 * 1024 * 1024);
        }),
      );
    },
  );

  it.effect("holds 10 files a message: the 11th and later are counted, not added", () => {
    const world = adaWorld();
    const paths = Array.from({ length: 11 }, (_, index) =>
      writeTestFile(world.folder, `photo-${index}.txt`, patternBytes(20, index)),
    );
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(
          world.draft,
          paths.map((filePath) => ({ kind: "path", path: filePath })),
        );
        let draft = draftIn(yield* attachments.view, world.draft);
        assert.strictEqual(draft?.attachments.length, 10);
        assert.strictEqual(draft?.notice, "A message holds up to 10 files. 1 was not added.");
        yield* attachments.addFiles(
          world.draft,
          paths.slice(0, 2).map((filePath) => ({ kind: "path", path: filePath })),
        );
        draft = draftIn(yield* attachments.view, world.draft);
        assert.strictEqual(draft?.notice, "A message holds up to 10 files. 2 were not added.");
        yield* attachments.dismissNotice(world.draft);
        draft = draftIn(yield* attachments.view, world.draft);
        assert.deepInclude(draft, { notice: null });
        yield* waitForAll(world.draft, "ready", 10);
      }),
    );
  });

  it.effect("opens no file past the room the draft has left, only counting it", () => {
    const world = adaWorld();
    const paths = Array.from({ length: 10 }, (_, index) =>
      writeTestFile(world.folder, `photo-${index}.txt`, patternBytes(20, index)),
    );
    // Past the cap: never opened, so never "could not read" either.
    const locked = writeTestFile(world.folder, "locked.txt", patternBytes(20));
    chmodSync(locked, 0o000);
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(
          world.draft,
          paths.slice(0, 8).map((filePath) => ({ kind: "path" as const, path: filePath })),
        );
        // Two left: a folder does not take one, the third file is counted.
        const folder = path.join(world.folder, "Holiday");
        mkdirSync(folder);
        yield* attachments.addFiles(world.draft, [
          { kind: "path", path: paths[8] ?? "" },
          { kind: "path", path: folder },
          { kind: "path", path: paths[9] ?? "" },
          { kind: "path", path: locked },
        ]);
        const draft = draftIn(yield* attachments.view, world.draft);
        assert.strictEqual(draft?.attachments.length, 10);
        assert.strictEqual(
          draft?.notice,
          "A message holds up to 10 files. 1 was not added. Folders and packages cannot be added.",
        );
        chmodSync(locked, 0o600);
        yield* waitForAll(world.draft, "ready", 10);
      }),
    );
  });

  it.effect(
    "refuses a folder, a relative path and a file it cannot read, and follows a link to its file",
    () => {
      const world = adaWorld();
      const folder = path.join(world.folder, "Holiday");
      mkdirSync(folder);
      const target = writeTestFile(world.folder, "target.txt", patternBytes(30));
      const link = path.join(world.folder, "shortcut.txt");
      symlinkSync(target, link);
      const locked = writeTestFile(world.folder, "locked.txt", patternBytes(30));
      chmodSync(locked, 0o000);
      const readable = process.getuid?.() === 0;
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [
            { kind: "path", path: folder },
            { kind: "path", path: "relative/notes.txt" },
            { kind: "path", path: link },
            ...(readable ? [] : [{ kind: "path" as const, path: locked }]),
          ]);
          const draft = draftIn(yield* waitForAll(world.draft, "ready", 1), world.draft);
          assert.deepStrictEqual(
            draft?.attachments.map((attachment) => attachment.name),
            ["shortcut.txt"],
          );
          assert.strictEqual(
            draft?.notice,
            readable
              ? "Folders and packages cannot be added. Zeke could not read 1 file."
              : "Folders and packages cannot be added. Zeke could not read 2 files.",
          );
          const [upload] = world.files.uploads;
          assert.deepStrictEqual(
            upload === undefined ? undefined : world.files.bytesOf(upload),
            patternBytes(30),
          );
          chmodSync(locked, 0o600);
        }),
      );
    },
  );

  it.effect(
    "fails a file that changes or goes away while it uploads; Try again reads it again",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "draft.bin", patternBytes(filePieceSize + 100));
      const gate = gateOn(world, "PUT", "/pieces/1");
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* gate.whenReached;
          rmSync(filePath);
          gate.open();
          const failed = yield* waitForAll(world.draft, "failed", 1);
          const [attachment] = draftIn(failed, world.draft)?.attachments ?? [];
          assert.strictEqual(attachment?.problem, uploadFailedSentence);
          // Back on the disk, with other contents: a new upload of what it holds now.
          const now = patternBytes(500, 3);
          writeTestFile(world.folder, "draft.bin", now);
          yield* attachments.retry(world.draft, attachment?.id ?? "");
          const ready = yield* waitForAll(world.draft, "ready", 1);
          assert.strictEqual(draftIn(ready, world.draft)?.attachments[0]?.size, 500);
          const upload = world.files.uploads.find((candidate) => candidate.status === "ready");
          assert.deepStrictEqual(
            upload === undefined ? undefined : world.files.bytesOf(upload),
            now,
          );
          // The first upload was removed from the server.
          assert.strictEqual(
            world.files.uploads.filter((candidate) => candidate.status === "removing").length,
            1,
          );
        }),
      );
    },
  );

  it.effect("takes pasted bytes with no file behind them, named for their kind", () => {
    const world = adaWorld();
    const bytes = pngBytes(2000);
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "bytes", name: "", size: bytes.length, bytes },
        ]);
        let draft = draftIn(yield* attachments.view, world.draft);
        assert.deepInclude(draft?.attachments[0], {
          name: "Pasted image.png",
          kind: "png",
          wantsPreview: true,
        });
        yield* attachments.setPreview(
          world.draft,
          draft?.attachments[0]?.id ?? "",
          null,
          null,
          null,
        );
        draft = draftIn(yield* waitForAll(world.draft, "ready", 1), world.draft);
        const [upload] = world.files.uploads;
        assert.deepStrictEqual(
          upload === undefined ? undefined : world.files.bytesOf(upload),
          bytes,
        );
        assert.strictEqual(upload?.kind, "png");
      }),
    );
  });
});

describe("an attachment's upload", () => {
  it.effect("stops when the attachment is removed, and the server's upload is removed", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "big.bin", patternBytes(2 * filePieceSize));
    const gate = gateOn(world, "PUT", "/pieces/1");
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* gate.whenReached;
        const [attachment] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
        assert.strictEqual(attachment?.status, "uploading");
        yield* attachments.remove(world.draft, attachment?.id ?? "");
        gate.open();
        yield* settleALot;
        assert.isUndefined(draftIn(yield* attachments.view, world.draft));
        assert.strictEqual(world.files.uploads[0]?.status, "removing");
        assert.strictEqual(fileRequests(world, "PUT", "/pieces/2").length, 0);
        assert.strictEqual(
          fileRequests(world, "DELETE", world.files.uploads[0]?.id ?? "-").length,
          1,
        );
      }),
    );
  });

  it.effect(
    "fails on an answer it does not expect, and Try again goes on from the first piece missing",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "two.bin", patternBytes(filePieceSize + 10));
      world.files.faults.push({
        method: "PUT",
        pathEnd: "/pieces/2",
        answer: { status: 500, body: {} },
      });
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const failed = draftIn(yield* waitForAll(world.draft, "failed", 1), world.draft);
          assert.deepInclude(failed?.attachments[0], {
            problem: uploadFailedSentence,
            uploadedBytes: filePieceSize,
          });
          assert.isFalse(failed?.canSend);
          yield* attachments.retry(world.draft, failed?.attachments[0]?.id ?? "");
          yield* waitForAll(world.draft, "ready", 1);
          assert.strictEqual(fileRequests(world, "PUT", "/pieces/1").length, 1);
          assert.strictEqual(fileRequests(world, "PUT", "/pieces/2").length, 2);
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        }),
      );
    },
  );

  it.effect("waits while offline and goes on by itself once the server answers", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        world.world.server.mode = "down";
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        const waiting = yield* waitForAttachments(
          (view) => draftIn(view, world.draft)?.offline === true,
        );
        assert.deepStrictEqual(statusesIn(waiting, world.draft), ["waiting"]);
        world.world.server.mode = "up";
        yield* TestClock.adjust(firstSendRetryPause);
        const ready = yield* waitForAll(world.draft, "ready", 1);
        assert.isFalse(draftIn(ready, world.draft)?.offline);
      }),
    );
  });

  it.effect("goes on at once when another call of the account gets an answer", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments, messages) =>
      Effect.gen(function* () {
        world.world.server.mode = "down";
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* waitForAttachments((view) => draftIn(view, world.draft)?.offline === true);
        world.world.server.mode = "up";
        // The window's focus loads the channel again: the server answers.
        yield* messages.refresh;
        yield* waitForAll(world.draft, "ready", 1);
      }),
    );
  });

  it.effect("cuts the pieces as the server answered at the start", () => {
    const world = adaWorld();
    world.files.settings.pieceSize = storeMinPieceSize;
    const bytes = patternBytes(2 * storeMinPieceSize + 7);
    const filePath = writeTestFile(world.folder, "cut.bin", bytes);
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* waitForAll(world.draft, "ready", 1);
        const [upload] = world.files.uploads;
        assert.deepStrictEqual(
          upload === undefined ? undefined : world.files.bytesOf(upload),
          bytes,
        );
        assert.strictEqual(fileRequests(world, "PUT", "/pieces/3").length, 1);
      }),
    );
  });

  it.effect(
    "fails when the workspace's storage is full, says so for the box, and Try again goes once there is room",
    () => {
      const world = adaWorld();
      world.files.settings.storageFull = true;
      const filePath = writeTestFile(world.folder, "big.txt", patternBytes(10));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const failed = yield* waitForAll(world.draft, "failed", 1);
          const draft = draftIn(failed, world.draft);
          const [attachment] = draft?.attachments ?? [];
          assert.strictEqual(attachment?.problem, "Storage is full.");
          assert.isTrue(attachment?.canRetry);
          assert.isTrue(draft?.storageFull);
          assert.isFalse(draft?.canSend);
          // It does not try again by itself: waiting does not clear it.
          yield* TestClock.adjust(tooManyUploadsPause);
          yield* settleALot;
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          world.files.settings.storageFull = false;
          yield* attachments.retry(world.draft, attachment?.id ?? "");
          const ready = yield* waitForAll(world.draft, "ready", 1);
          assert.isFalse(draftIn(ready, world.draft)?.storageFull);
        }),
      );
    },
  );

  it.effect(
    "fails with its own sentence when too many uploads are open, and Try again goes once one is gone",
    () => {
      const world = adaWorld();
      // Twenty uploads not sent yet, from another computer of Ada's: the
      // removal of this installation's unsent uploads leaves them.
      for (let index = 0; index < 20; index += 1) {
        world.files.uploads.push({
          id: crypto.randomUUID(),
          workspaceId: world.engine,
          channelId: world.general.id,
          uploaderId: ada.id,
          name: `elsewhere-${index}.txt`,
          size: 1,
          width: null,
          height: null,
          pieceSize: filePieceSize,
          status: "ready",
          pieces: new Map(),
          kind: null,
          preview: null,
          media: null,
          durationMillis: null,
          pages: null,
          messageId: null,
        });
      }
      const filePath = writeTestFile(world.folder, "one-more.txt", patternBytes(10));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const failed = yield* waitForAll(world.draft, "failed", 1);
          const [attachment] = draftIn(failed, world.draft)?.attachments ?? [];
          assert.strictEqual(
            attachment?.problem,
            "You have 20 files waiting to be sent. Send or remove some, then try again.",
          );
          // It does not try again by itself: waiting does not clear it.
          yield* TestClock.adjust(tooManyUploadsPause);
          yield* settleALot;
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          const [first] = world.files.uploads;
          if (first !== undefined) first.status = "removing";
          yield* attachments.retry(world.draft, attachment?.id ?? "");
          yield* waitForAll(world.draft, "ready", 1);
        }),
      );
    },
  );

  it.effect("fails, and removes the upload, when the server answers pieces it cannot send", () => {
    const world = adaWorld();
    const fileId = crypto.randomUUID();
    world.files.faults.push({
      method: "POST",
      pathEnd: "/files",
      answer: {
        status: 200,
        body: { _tag: "FileUploadStarted", fileId, pieceSize: 1024, pieces: 1 },
      },
    });
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        const failed = yield* waitForAll(world.draft, "failed", 1);
        assert.strictEqual(
          draftIn(failed, world.draft)?.attachments[0]?.problem,
          uploadFailedSentence,
        );
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "PUT", "").length, 0);
        assert.strictEqual(fileRequests(world, "DELETE", fileId).length, 1);
      }),
    );
  });

  it.effect("waits on a 401 for Accounts to confirm the token, then goes on by itself", () => {
    const world = adaWorld();
    world.files.faults.push({
      method: "POST",
      pathEnd: "/files",
      answer: { status: 401, body: { _tag: "NotSignedIn", message: "Sign in." } },
    });
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        // The check of the token waits until released, so it is seen.
        const answering = world.world.server.answer;
        const release = Promise.withResolvers<void>();
        const checked = Promise.withResolvers<void>();
        world.world.server.answer = async (input, init) => {
          const response = await answering(input, init);
          if (requestUrl(input).pathname === "/api/me") {
            checked.resolve();
            await release.promise;
          }
          return response;
        };
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* Effect.promise(() => checked.promise);
        yield* settleALot;
        assert.deepStrictEqual(statusesIn(yield* attachments.view, world.draft), ["waiting"]);
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        // `Accounts` confirms the token: the upload goes on by itself.
        release.resolve();
        yield* waitForAll(world.draft, "ready", 1);
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 2);
      }),
    );
  });

  it.effect("starts again on the server's limit of uploads after a pause", () => {
    const world = adaWorld();
    world.files.settings.tooManyNext = 1;
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* waitForAll(world.draft, "waiting", 1);
        yield* settleALot;
        assert.strictEqual(world.files.uploads.length, 0);
        yield* TestClock.adjust(tooManyUploadsPause);
        yield* waitForAll(world.draft, "ready", 1);
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 2);
      }),
    );
  });

  it.effect("starts again from nothing when the server no longer holds the upload", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "two.bin", patternBytes(filePieceSize + 10));
    const gate = gateOn(world, "PUT", "/pieces/2");
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* gate.whenReached;
        // The sweep removed it meanwhile.
        world.files.sweep();
        gate.open();
        yield* waitForAll(world.draft, "ready", 1);
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 2);
        assert.strictEqual(
          world.files.uploads.filter((upload) => upload.status === "ready").length,
          1,
        );
      }),
    );
  });

  it.effect("keeps a program by its name in the tray as blocked, never uploaded", () => {
    const world = adaWorld();
    const program = writeTestFile(world.folder, "setup.exe", patternBytes(10));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: program }]);
        const draft = draftIn(yield* attachments.view, world.draft);
        assert.deepInclude(draft?.attachments[0], {
          status: "blocked",
          problem: "Programs can't be sent.",
          canRetry: false,
        });
        assert.isFalse(draft?.canSend);
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 0);
      }),
    );
  });

  it.effect("blocks a disk image by its name, and taking it out turns Send on again", () => {
    const world = adaWorld();
    const image = writeTestFile(world.folder, "windows-installer.iso", patternBytes(10));
    const notes = writeTestFile(world.folder, "notes.txt", patternBytes(10));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "path", path: image },
          { kind: "path", path: notes },
        ]);
        const view = yield* waitForAttachments(
          (current) => draftIn(current, world.draft)?.attachments[1]?.status === "ready",
        );
        const draft = draftIn(view, world.draft);
        assert.deepInclude(draft?.attachments[0], {
          status: "blocked",
          problem: "Programs can't be sent.",
          canRetry: false,
        });
        // A blocked file holds Send, though the other is ready.
        assert.isFalse(draft?.canSend);
        // Only the text file was started: nothing of the disk image reached the server.
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        yield* attachments.remove(world.draft, draft?.attachments[0]?.id ?? "");
        const after = draftIn(yield* attachments.view, world.draft);
        assert.deepStrictEqual(
          after?.attachments.map((attachment) => attachment.status),
          ["ready"],
        );
        assert.isTrue(after?.canSend);
      }),
    );
  });

  it.effect("turns a file blocked when the server refuses its bytes as a program's", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    world.files.faults.push({
      method: "PUT",
      pathEnd: "/pieces/1",
      answer: {
        status: 400,
        body: { _tag: "FileTypeBlocked", message: "Programs can't be sent." },
      },
    });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        const view = yield* waitForAttachments(
          (current) => draftIn(current, world.draft)?.attachments[0]?.status === "blocked",
        );
        const draft = draftIn(view, world.draft);
        assert.deepInclude(draft?.attachments[0], {
          problem: "Programs can't be sent.",
          canRetry: false,
        });
        assert.isFalse(draft?.canSend);
        yield* settleALot;
        // Never tried again by itself: one start, one piece.
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
      }),
    );
  });

  it.effect(
    "removes the upload and starts once more when a piece was written too often, then fails",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      const tooManyWrites = {
        method: "PUT",
        pathEnd: "/pieces/1",
        answer: { status: 409, body: { _tag: "TooManyFileWrites", message: "Start again." } },
      };
      world.files.faults.push(tooManyWrites);
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* waitForAll(world.draft, "ready", 1);
          const [first, second] = world.files.uploads;
          assert.strictEqual(first?.status, "removing");
          assert.strictEqual(second?.status, "ready");
          // Refused on both uploads: "Upload failed.", the second removed too.
          world.files.faults.push(tooManyWrites, tooManyWrites);
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const failed = yield* waitForAttachments(
            (view) => draftIn(view, world.draft)?.attachments[1]?.status === "failed",
          );
          assert.strictEqual(
            draftIn(failed, world.draft)?.attachments[1]?.problem,
            "Upload failed.",
          );
          assert.strictEqual(world.files.uploads.length, 4);
          yield* settleALot;
          assert.strictEqual(world.files.uploads[2]?.status, "removing");
        }),
      );
    },
  );

  it.effect(
    "waits for the old upload's removal before starting once more, at the limit of open uploads",
    () => {
      const world = adaWorld();
      // Another computer of Ada's holds all the open uploads but one.
      for (let index = 0; index < maxOpenUploads - 1; index += 1) {
        world.files.uploads.push({
          id: crypto.randomUUID(),
          workspaceId: world.engine,
          channelId: world.general.id,
          uploaderId: ada.id,
          name: `elsewhere-${index}.txt`,
          installationId: crypto.randomUUID(),
          size: 1,
          width: null,
          height: null,
          pieceSize: filePieceSize,
          status: "uploading",
          pieces: new Map(),
          kind: null,
          preview: null,
          media: null,
          durationMillis: null,
          pages: null,
          messageId: null,
        });
      }
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      world.files.faults.push({
        method: "PUT",
        pathEnd: "/pieces/1",
        answer: { status: 409, body: { _tag: "TooManyFileWrites", message: "Start again." } },
      });
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* waitForAll(world.draft, "ready", 1);
          const [first, second] = world.files.uploads.slice(maxOpenUploads - 1);
          assert.strictEqual(first?.status, "removing");
          assert.strictEqual(second?.status, "ready");
        }),
      );
    },
  );

  it.effect("completes without a preview the server refuses for too many writes", () => {
    const world = adaWorld();
    const image = writeTestFile(world.folder, "photo.png", pngBytes(100));
    world.files.faults.push({
      method: "PUT",
      pathEnd: "/preview",
      answer: { status: 409, body: { _tag: "TooManyFileWrites", message: "No more." } },
    });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: image }]);
        yield* settleALot;
        const [attachment] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
        yield* attachments.setPreview(world.draft, attachment?.id ?? "", pngBytes(50), 64, 48);
        yield* waitForAll(world.draft, "ready", 1);
        assert.strictEqual(world.files.uploads.length, 1);
        assert.deepInclude(world.files.uploads[0], { status: "ready", preview: null });
        assert.strictEqual(fileRequests(world, "PUT", "/preview").length, 1);
      }),
    );
  });

  it.effect("completes again, with no new upload, after the completion's answer was lost", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    world.files.lostAnswers.push({ method: "POST", pathEnd: "/complete" });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* waitForAttachments((view) => draftIn(view, world.draft)?.offline === true);
        assert.strictEqual(world.files.uploads[0]?.status, "ready");
        yield* TestClock.adjust(firstSendRetryPause);
        yield* waitForAll(world.draft, "ready", 1);
        // The server answered the completion again: one upload, completed twice.
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        assert.strictEqual(fileRequests(world, "POST", "/complete").length, 2);
        assert.strictEqual(fileRequests(world, "PUT", "/pieces/1").length, 1);
        assert.strictEqual(world.files.uploads.length, 1);
      }),
    );
  });

  it.effect(
    "waits for the window's preview, starts with the image's size, and stores the preview after piece 1",
    () => {
      const world = adaWorld();
      const image = writeTestFile(world.folder, "photo.png", pngBytes(filePieceSize + 50));
      const preview = pngBytes(300);
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: image }]);
          yield* settleALot;
          const [attachment] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
          assert.deepInclude(attachment, { kind: "png", wantsPreview: true, status: "waiting" });
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 0);
          // The window reads the image from the main process to make it.
          const source = yield* attachments.readImage(world.draft, attachment?.id ?? "");
          assert.strictEqual(source?.length, filePieceSize + 50);
          yield* attachments.setPreview(world.draft, attachment?.id ?? "", preview, 640, 480);
          const ready = yield* waitForAll(world.draft, "ready", 1);
          assert.isFalse(draftIn(ready, world.draft)?.attachments[0]?.wantsPreview);
          const [upload] = world.files.uploads;
          assert.deepInclude(upload, { width: 640, height: 480, kind: "png" });
          assert.deepStrictEqual(upload?.preview, preview);
          const order = world.world.server.requests
            .filter((request) => request.path.includes("/files"))
            .map((request) => request.path.split("/").slice(-2).join("/"));
          assert.deepStrictEqual(order.slice(-4), [
            "pieces/1",
            `${upload?.id}/preview`,
            "pieces/2",
            `${upload?.id}/complete`,
          ]);
        }),
      );
    },
  );

  it.effect(
    "waits for a video's poster and length and a sound's length, and starts with them",
    () => {
      const world = adaWorld();
      const videoBytes = patternBytes(filePieceSize + 70);
      videoBytes.set([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), 0, 0, 2, 0]);
      videoBytes.set(new TextEncoder().encode("isommp42"), 16);
      const video = writeTestFile(world.folder, "clip.mp4", videoBytes);
      const soundBytes = patternBytes(4000);
      soundBytes.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
      const sound = writeTestFile(world.folder, "hum.mp3", soundBytes);
      const quiet = writeTestFile(world.folder, "quiet.mp3", soundBytes);
      const poster = pngBytes(300);
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [
            { kind: "path", path: video },
            { kind: "path", path: sound },
            { kind: "path", path: quiet },
          ]);
          yield* settleALot;
          const [clip, hum, still] =
            draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
          assert.deepInclude(clip, { kind: null, media: "mp4", wantsPreview: true });
          assert.deepInclude(hum, { kind: null, media: "mp3", wantsPreview: true });
          // Nothing starts before the window's player has read them.
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 0);
          // The window's player reads the whole video, and the whole sound.
          assert.strictEqual(
            (yield* attachments.readImage(world.draft, clip?.id ?? ""))?.length,
            filePieceSize + 70,
          );
          assert.strictEqual(
            (yield* attachments.readImage(world.draft, hum?.id ?? ""))?.length,
            4000,
          );
          yield* attachments.setPreview(world.draft, clip?.id ?? "", poster, 1280, 720, 12_345);
          // A sound's length comes with no picture; one it could not read, with none.
          yield* attachments.setPreview(world.draft, hum?.id ?? "", null, null, null, 221_000);
          yield* attachments.setPreview(world.draft, still?.id ?? "", null, null, null, null);
          yield* waitForAll(world.draft, "ready", 3);
          const clipUpload = world.files.uploads.find((upload) => upload.name === "clip.mp4");
          assert.deepInclude(clipUpload, {
            media: "mp4",
            width: 1280,
            height: 720,
            durationMillis: 12_345,
          });
          assert.deepStrictEqual(clipUpload?.preview, poster);
          const humUpload = world.files.uploads.find((upload) => upload.name === "hum.mp3");
          assert.deepInclude(humUpload, { media: "mp3", preview: null, durationMillis: 221_000 });
          const quietUpload = world.files.uploads.find((upload) => upload.name === "quiet.mp3");
          assert.deepInclude(quietUpload, { media: "mp3", preview: null, durationMillis: null });
        }),
      );
    },
  );

  it.effect("hands the window no whole file past what it may hold for a poster or a page", () => {
    const world = adaWorld();
    const large = path.join(world.folder, "large.pdf");
    writeFileSync(large, "%PDF-1.7\n");
    truncateSync(large, mediaSourceMaxSize + 1);
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: large }]);
        const [held] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
        assert.deepInclude(held, { media: "pdf", wantsPreview: true });
        assert.isNull(yield* attachments.readImage(world.draft, held?.id ?? ""));
        yield* attachments.remove(world.draft, held?.id ?? "");
      }),
    );
  });

  it.effect(
    "waits for a PDF's first page and page count, and starts with them; one locked starts with neither",
    () => {
      const world = adaWorld();
      const pdfBytes = patternBytes(filePieceSize + 90);
      pdfBytes.set(new TextEncoder().encode("%PDF-1.7\n"));
      const report = writeTestFile(world.folder, "report.pdf", pdfBytes);
      const locked = writeTestFile(world.folder, "locked.pdf", pdfBytes);
      const page = pngBytes(300);
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [
            { kind: "path", path: report },
            { kind: "path", path: locked },
          ]);
          yield* settleALot;
          const [first, second] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
          assert.deepInclude(first, { kind: null, media: "pdf", wantsPreview: true });
          assert.deepInclude(second, { kind: null, media: "pdf", wantsPreview: true });
          // Nothing starts before the window has drawn its first page.
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 0);
          // pdf.js in the window reads the whole PDF.
          assert.strictEqual(
            (yield* attachments.readImage(world.draft, first?.id ?? ""))?.length,
            filePieceSize + 90,
          );
          yield* attachments.setPreview(world.draft, first?.id ?? "", page, 816, 1056, null, 3);
          // Locked with a password: no picture and no page count.
          yield* attachments.setPreview(
            world.draft,
            second?.id ?? "",
            null,
            null,
            null,
            null,
            null,
          );
          yield* waitForAll(world.draft, "ready", 2);
          const reportUpload = world.files.uploads.find((upload) => upload.name === "report.pdf");
          assert.deepInclude(reportUpload, {
            media: "pdf",
            width: 816,
            height: 1056,
            pages: 3,
            durationMillis: null,
          });
          assert.deepStrictEqual(reportUpload?.preview, page);
          const lockedUpload = world.files.uploads.find((upload) => upload.name === "locked.pdf");
          assert.deepInclude(lockedUpload, { media: "pdf", preview: null, pages: null });
        }),
      );
    },
  );

  it.effect(
    "hands the window no bytes of an image whose header says too many pixels to decode",
    () => {
      const world = adaWorld();
      const huge = writeTestFile(world.folder, "huge.png", pngBytes(5000, 30_000, 30_000));
      const plain = writeTestFile(world.folder, "plain.png", pngBytes(5000));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [
            { kind: "path", path: huge },
            { kind: "path", path: plain },
          ]);
          const [first, second] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
          assert.isNull(yield* attachments.readImage(world.draft, first?.id ?? ""));
          assert.strictEqual(
            (yield* attachments.readImage(world.draft, second?.id ?? ""))?.length,
            5000,
          );
        }),
      );
    },
  );

  it.effect("starts without a preview when the window does not answer in time", () => {
    const world = adaWorld();
    const image = writeTestFile(world.folder, "photo.png", pngBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: image }]);
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 0);
        yield* TestClock.adjust(previewWaitMillis);
        yield* waitForAll(world.draft, "ready", 1);
        assert.deepInclude(world.files.uploads[0], { width: null, height: null, preview: null });
        // A preview that comes after the upload is complete is dropped.
        const [attachment] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
        yield* attachments.setPreview(world.draft, attachment?.id ?? "", pngBytes(50), 10, 10);
        assert.strictEqual(fileRequests(world, "PUT", "/preview").length, 0);
      }),
    );
  });

  it.effect("drops the drafts of an account that signs out, uploads stopped", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "big.bin", patternBytes(2 * filePieceSize));
    const gate = gateOn(world, "PUT", "/pieces/1");
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* gate.whenReached;
        yield* (yield* Accounts).signOut(ada.id);
        yield* waitForAttachments((view) => view.drafts.length === 0);
        gate.open();
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "PUT", "/pieces/2").length, 0);
      }),
    );
  });

  it.effect("asks the server to remove every upload not sent at a clean quit", () => {
    const world = adaWorld();
    const first = writeTestFile(world.folder, "first.txt", patternBytes(10, 1));
    const second = writeTestFile(world.folder, "second.txt", patternBytes(10, 2));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "path", path: first },
          { kind: "path", path: second },
        ]);
        yield* waitForAll(world.draft, "ready", 2);
        yield* attachments.removeUnsentUploads;
        yield* settleALot;
        assert.deepStrictEqual(
          world.files.uploads.map((upload) => upload.status),
          ["removing", "removing"],
        );
      }),
    );
  });

  it.effect("drops the draft of a channel the server says is gone", () => {
    const world = adaWorld();
    world.files.faults.push({
      method: "POST",
      pathEnd: "/files",
      answer: { status: 404, body: { _tag: "ChannelNotFound", message: "No." } },
    });
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* waitForAttachments((view) => view.drafts.length === 0);
      }),
    );
  });

  it.effect("fails with its own sentence for someone who may not post in the channel", () => {
    const world = adaWorld();
    world.files.faults.push({
      method: "POST",
      pathEnd: "/files",
      answer: { status: 403, body: { _tag: "WorkspaceActionNotAllowed", message: "Join first." } },
    });
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        const failed = yield* waitForAll(world.draft, "failed", 1);
        assert.strictEqual(
          draftIn(failed, world.draft)?.attachments[0]?.problem,
          "You can't add files here.",
        );
      }),
    );
  });
});

describe("sending with files", () => {
  it.effect(
    "waits for the uploads still running, then queues the message once they are ready",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "big.bin", patternBytes(filePieceSize + 1));
      const gate = gateOn(world, "PUT", "/pieces/2");
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* gate.whenReached;
          const ids =
            draftIn(yield* attachments.view, world.draft)?.attachments.map(({ id }) => id) ?? [];
          const sent = yield* attachments.send(world.draft, "Look", ids, false);
          assert.strictEqual(sent.outcome, "waiting-for-files");
          const waiting = draftIn(yield* attachments.view, world.draft);
          // The text is not in the view: the window shows what was typed.
          assert.deepStrictEqual(waiting?.sending, { clientMessageId: sent.clientMessageId });
          assert.isFalse(waiting?.canSend);
          // A second send of the box waits its turn.
          assert.strictEqual(
            (yield* attachments.send(world.draft, "Again", ids, false)).outcome,
            "busy",
          );
          assert.strictEqual(sendBodies(world).length, 0);
          gate.open();
          const ended = yield* waitForAttachments(
            (view) =>
              draftIn(view, world.draft)?.sendEnded?.clientMessageId === sent.clientMessageId,
          );
          assert.deepInclude(draftIn(ended, world.draft), {
            attachments: [],
            sending: null,
            sendEnded: { clientMessageId: sent.clientMessageId ?? "", queued: true },
          });
          // Taken by the window: the view stops carrying it.
          yield* attachments.clearSendEnded(world.draft, "another-send");
          assert.isDefined(draftIn(yield* attachments.view, world.draft));
          yield* attachments.clearSendEnded(world.draft, sent.clientMessageId ?? "");
          assert.isUndefined(draftIn(yield* attachments.view, world.draft));
          yield* waitForMessages((view) =>
            (view.channel?.messages ?? []).some(
              (message) => message.text === "Look" && message.files?.length === 1,
            ),
          );
          assert.strictEqual(sendBodies(world).at(-1)?.clientMessageId, sent.clientMessageId);
        }),
      );
    },
  );

  it.effect("ends a waiting send when one of its uploads fails, its files kept in the tray", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "big.bin", patternBytes(filePieceSize + 1));
    const gate = gateOn(world, "PUT", "/pieces/2");
    world.files.faults.push({
      method: "POST",
      pathEnd: "/complete",
      answer: { status: 500, body: {} },
    });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* gate.whenReached;
        const ids =
          draftIn(yield* attachments.view, world.draft)?.attachments.map(({ id }) => id) ?? [];
        const sent = yield* attachments.send(world.draft, "Look", ids, false);
        gate.open();
        const ended = yield* waitForAttachments(
          (view) =>
            draftIn(view, world.draft)?.sendEnded !== null &&
            draftIn(view, world.draft)?.sendEnded !== undefined,
        );
        assert.deepInclude(draftIn(ended, world.draft)?.sendEnded, {
          clientMessageId: sent.clientMessageId ?? "",
          queued: false,
        });
        assert.deepStrictEqual(statusesIn(ended, world.draft), ["failed"]);
        assert.strictEqual(sendBodies(world).length, 0);
      }),
    );
  });

  it.effect("sends only the files still in the draft: one removed just before stays out", () => {
    const world = adaWorld();
    const first = writeTestFile(world.folder, "first.txt", patternBytes(10, 1));
    const second = writeTestFile(world.folder, "second.txt", patternBytes(10, 2));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "path", path: first },
          { kind: "path", path: second },
        ]);
        const ready = yield* waitForAll(world.draft, "ready", 2);
        const ids = draftIn(ready, world.draft)?.attachments.map(({ id }) => id) ?? [];
        yield* attachments.remove(world.draft, ids[0] ?? "");
        const sent = yield* attachments.send(world.draft, "", ids, false);
        assert.strictEqual(sent.outcome, "queued");
        yield* waitForMessages((view) =>
          (view.channel?.messages ?? []).some((message) => message.files?.length === 1),
        );
        const kept = world.files.uploads.find((upload) => upload.name === "second.txt");
        assert.deepStrictEqual(sendBodies(world).at(-1)?.fileIds, [kept?.id ?? ""]);
        assert.strictEqual(
          world.files.uploads.find((upload) => upload.name === "first.txt")?.status,
          "removing",
        );
      }),
    );
  });

  it.effect(
    "queues a message with ready files offline, and sends it with the same files once back",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      return run(world, (attachments, messages) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const ids =
            draftIn(yield* waitForAll(world.draft, "ready", 1), world.draft)?.attachments.map(
              ({ id }) => id,
            ) ?? [];
          world.world.server.mode = "down";
          const sent = yield* attachments.send(world.draft, "Offline", ids, false);
          assert.strictEqual(sent.outcome, "queued");
          const waiting = yield* waitForMessages(
            (view) =>
              view.channel?.sendQueueStatus === "offline" &&
              (view.channel.unsent ?? []).some(
                (row) => row.status === "waiting" && row.files?.[0]?.name === "notes.txt",
              ),
          );
          assert.strictEqual(waiting.channel?.sendQueueStatus, "offline");
          // Queued under its channel's three fields alone, nothing of the draft's place.
          const [queued] = yield* (yield* Cache).unsentMessages(ada.id);
          assert.isFalse(queued !== undefined && "parentMessageId" in queued);
          assert.strictEqual(queued?.files?.length, 1);
          // Text alone still queues offline, as always.
          assert.strictEqual(
            yield* messages.send(ada.id, world.engine, world.general.id, "Text alone", null),
            "queued",
          );
          world.world.server.mode = "up";
          yield* TestClock.adjust(firstSendRetryPause);
          yield* waitForMessages((view) =>
            (view.channel?.messages ?? []).some(
              (message) => message.text === "Offline" && message.files?.length === 1,
            ),
          );
          const bodies = sendBodies(world).filter(
            (body) => body.clientMessageId === sent.clientMessageId,
          );
          assert.isAbove(bodies.length, 1);
          const [upload] = world.files.uploads;
          for (const body of bodies) {
            assert.deepStrictEqual(body.fileIds, [upload?.id ?? ""]);
          }
        }),
      );
    },
  );

  it.effect("marks a message Not sent when the server no longer holds its files", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        const ids =
          draftIn(yield* waitForAll(world.draft, "ready", 1), world.draft)?.attachments.map(
            ({ id }) => id,
          ) ?? [];
        // A day later: the sweep removed the upload never sent.
        world.files.sweep();
        yield* attachments.send(world.draft, "Late", ids, false);
        const view = yield* waitForMessages((current) =>
          (current.channel?.unsent ?? []).some((row) => row.status === "not-sent"),
        );
        assert.deepInclude(view.channel?.unsent[0], {
          text: "Late",
          problem: problemSentences["files-gone"],
          canTryAgain: false,
          canDelete: true,
        });
        // A try would be refused again: Try again does nothing.
        const sends = sendBodies(world).length;
        yield* (yield* Messages).retryUnsent(
          ada.id,
          world.engine,
          world.general.id,
          view.channel?.unsent[0]?.clientMessageId ?? "",
        );
        yield* settleALot;
        assert.strictEqual(sendBodies(world).length, sends);
        assert.strictEqual((yield* (yield* Cache).unsentMessages(ada.id))[0]?.status, "not-sent");
      }),
    );
  });

  it.effect("sends a reply with files to its thread", () => {
    const world = adaWorld();
    const parent = world.messageRoutes.post(world.general, grace, "A thread");
    const filePath = writeTestFile(world.folder, "answer.txt", patternBytes(40));
    return run(world, (attachments, messages) =>
      Effect.gen(function* () {
        yield* waitForMessages((view) =>
          (view.channel?.messages ?? []).some((message) => message.id === parent.id),
        );
        yield* messages.openThread(ada.id, world.engine, world.general.id, parent.id);
        const replyDraft = { ...world.draft, parentMessageId: parent.id };
        yield* attachments.addFiles(replyDraft, [{ kind: "path", path: filePath }]);
        const ids =
          draftIn(yield* waitForAll(replyDraft, "ready", 1), replyDraft)?.attachments.map(
            ({ id }) => id,
          ) ?? [];
        const sent = yield* attachments.send(replyDraft, "", ids, true);
        assert.strictEqual(sent.outcome, "queued");
        yield* waitForMessages((view) =>
          (view.channel?.thread?.replies ?? []).some(
            (reply) => reply.files?.[0]?.name === "answer.txt",
          ),
        );
        assert.deepInclude(
          JSON.parse(
            world.world.server.requests
              .filter(
                (request) =>
                  request.path.split("?")[0]?.endsWith("/messages") && request.method === "POST",
              )
              .at(-1)?.body ?? "{}",
          ),
          {
            parentMessageId: parent.id,
            alsoInChannel: true,
          },
        );
      }),
    );
  });
});

describe("uploads that meet each other", () => {
  it.effect("run three at a time: a fourth waits its turn and starts when one ends", () => {
    const world = adaWorld();
    const paths = [1, 2, 3, 4].map((seed) =>
      writeTestFile(world.folder, `file-${seed}.txt`, patternBytes(10, seed)),
    );
    // Each first piece waits until released, one by one.
    const held: Array<() => void> = [];
    world.files.watchers.push(async (method, requestPath) => {
      if (method === "PUT" && requestPath.endsWith("/pieces/1")) {
        await new Promise<void>((resolve) => held.push(resolve));
      }
    });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(
          world.draft,
          paths.map((filePath) => ({ kind: "path", path: filePath })),
        );
        yield* waitForServer(() => held.length === 3);
        yield* settleALot;
        assert.strictEqual(held.length, 3);
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 3);
        assert.deepStrictEqual(statusesIn(yield* attachments.view, world.draft), [
          "uploading",
          "uploading",
          "uploading",
          "waiting",
        ]);
        // One ends: the fourth starts.
        held[0]?.();
        yield* waitForServer(() => held.length === 4);
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 4);
        for (const release of held) release();
        yield* waitForAll(world.draft, "ready", 4);
      }),
    );
  });

  it.effect(
    "remove an upload taken out while its start is out once its id is known, and send no piece",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      const gate = gateOn(world, "POST", "/files");
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* gate.whenReached;
          const [held] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
          // The removal waits for the start, which records its id first.
          const removing = yield* Effect.forkChild(attachments.remove(world.draft, held?.id ?? ""));
          yield* settleALot;
          gate.open();
          yield* Fiber.join(removing);
          yield* waitForServer(() => world.files.uploads[0]?.status === "removing");
          assert.isUndefined(draftIn(yield* attachments.view, world.draft));
          assert.strictEqual(fileRequests(world, "PUT", "").length, 0);
          assert.strictEqual(
            fileRequests(world, "DELETE", world.files.uploads[0]?.id ?? "-").length,
            1,
          );
          yield* settleALot;
          assert.deepStrictEqual(yield* (yield* Cache).openUploads(ada.id), []);
        }),
      );
    },
  );

  it.effect(
    "keep an upload that starts at the moment the server is asked to remove the unsent ones",
    () => {
      const world = adaWorld();
      // Every ask at start-up cannot reach the server: the next answer asks again.
      world.files.settings.unsentRemovalDownNext = 1000;
      const first = writeTestFile(world.folder, "first.txt", patternBytes(10, 1));
      const second = writeTestFile(world.folder, "second.txt", patternBytes(10, 2));
      const removalCalls = () =>
        world.world.server.requests.filter((request) => request.path === unsentUploadsRemovePath);
      return run(world, (attachments, messages) =>
        Effect.gen(function* () {
          yield* settleALot;
          world.files.settings.unsentRemovalDownNext = 0;
          const before = removalCalls().length;
          // A start is out when the ask comes: the ask waits for its id.
          const start = gateOn(world, "POST", "/files");
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: first }]);
          yield* start.whenReached;
          yield* Effect.forkChild(messages.refresh);
          yield* settleALot;
          assert.strictEqual(removalCalls().length, before);
          // The ask is out when a start comes: the start waits for it.
          const answering = world.world.server.answer;
          const asked = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<void>();
          world.world.server.answer = async (input, init) => {
            if (requestUrl(input).pathname === unsentUploadsRemovePath) {
              asked.resolve();
              await answer.promise;
            }
            return answering(input, init);
          };
          start.open();
          yield* Effect.promise(() => asked.promise);
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: second }]);
          yield* settleALot;
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          answer.resolve();
          yield* waitForAll(world.draft, "ready", 2);
          yield* settleALot;
          // Both kept: the first named in what to keep, the second started after.
          const [call] = removalCalls().slice(before);
          assert.deepStrictEqual(JSON.parse(call?.body ?? "{}"), {
            installationId: testInstallationId,
            keep: [uploadNamed(world, "first.txt")?.id],
          });
          assert.deepStrictEqual(
            world.files.uploads.map((upload) => upload.status),
            ["ready", "ready"],
          );
        }),
      );
    },
  );
});

describe("a draft left open near the server's sweep", () => {
  it.effect(
    "uploads its file again from the disk, removing the old upload, and sends the new one",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* waitForAll(world.draft, "ready", 1);
          const [first] = world.files.uploads;
          // Not yet: an hour before the age, nothing goes again.
          yield* TestClock.adjust(uploadRefreshAgeMillis - 60 * 60 * 1000);
          yield* settleALot;
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          // The next check past the age uploads it again.
          yield* TestClock.adjust(60 * 60 * 1000 + uploadRefreshCheckMillis);
          yield* waitForServer(() => world.files.uploads[1]?.status === "ready");
          const ready = yield* waitForAll(world.draft, "ready", 1);
          assert.strictEqual(first?.status, "removing");
          const second = world.files.uploads[1];
          assert.deepStrictEqual(
            second === undefined ? undefined : world.files.bytesOf(second),
            patternBytes(100),
          );
          const ids = draftIn(ready, world.draft)?.attachments.map(({ id }) => id) ?? [];
          assert.strictEqual(
            (yield* attachments.send(world.draft, "A day later", ids, false)).outcome,
            "queued",
          );
          yield* waitForMessages((view) =>
            (view.channel?.messages ?? []).some((message) => message.text === "A day later"),
          );
          assert.deepStrictEqual(sendBodies(world).at(-1)?.fileIds, [second?.id ?? ""]);
        }),
      );
    },
  );

  it.effect("starts the new upload only once the old one's removal is done", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        yield* waitForAll(world.draft, "ready", 1);
        const [first] = world.files.uploads;
        // The old upload counts toward the storage pool until it is removed.
        const removal = gateOn(world, "DELETE", first?.id ?? "");
        yield* TestClock.adjust(uploadRefreshAgeMillis + uploadRefreshCheckMillis);
        yield* removal.whenReached;
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        removal.open();
        yield* waitForServer(() => world.files.uploads[1]?.status === "ready");
        yield* waitForAll(world.draft, "ready", 1);
        const requests = world.world.server.requests;
        const removedAt = requests.findIndex(
          (request) => request.method === "DELETE" && request.path.endsWith(first?.id ?? ""),
        );
        const startedAt = requests.findLastIndex(
          (request) => request.method === "POST" && request.path.endsWith("/files"),
        );
        assert.isAbove(removedAt, -1);
        assert.isAbove(startedAt, removedAt);
        assert.strictEqual(first?.status, "removing");
      }),
    );
  });

  it.effect(
    "waits for the connection when the old upload's removal cannot reach the server, then goes",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* waitForAll(world.draft, "ready", 1);
          const [first] = world.files.uploads;
          world.files.faults.push({
            method: "DELETE",
            pathEnd: first?.id ?? "",
            answer: "network",
          });
          yield* TestClock.adjust(uploadRefreshAgeMillis + uploadRefreshCheckMillis);
          yield* waitForAll(world.draft, "waiting", 1);
          yield* settleALot;
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          // The next try removes the old upload first, then starts the new one.
          yield* TestClock.adjust(60 * 1000);
          yield* waitForServer(() => world.files.uploads[1]?.status === "ready");
          assert.strictEqual(first?.status, "removing");
        }),
      );
    },
  );

  it.effect(
    "removes the old upload when the file is taken out while its removal waits, and starts nothing",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          yield* waitForAll(world.draft, "ready", 1);
          const [first] = world.files.uploads;
          world.files.faults.push({
            method: "DELETE",
            pathEnd: first?.id ?? "",
            answer: "network",
          });
          yield* TestClock.adjust(uploadRefreshAgeMillis + uploadRefreshCheckMillis);
          yield* waitForAll(world.draft, "waiting", 1);
          const [attachment] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
          yield* attachments.remove(world.draft, attachment?.id ?? "");
          yield* settleALot;
          yield* TestClock.adjust(60 * 1000);
          yield* settleALot;
          assert.isUndefined(draftIn(yield* attachments.view, world.draft));
          assert.strictEqual(first?.status, "removing");
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        }),
      );
    },
  );

  it.effect("goes again, with its preview, from pasted bytes the app still holds", () => {
    const world = adaWorld();
    const bytes = pngBytes(2000);
    const preview = pngBytes(300);
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "bytes", name: "", size: bytes.length, bytes },
        ]);
        const [held] = draftIn(yield* attachments.view, world.draft)?.attachments ?? [];
        yield* attachments.setPreview(world.draft, held?.id ?? "", preview, 64, 48);
        yield* waitForAll(world.draft, "ready", 1);
        yield* TestClock.adjust(uploadRefreshAgeMillis + uploadRefreshCheckMillis);
        yield* waitForServer(() => world.files.uploads[1]?.status === "ready");
        assert.deepInclude(world.files.uploads[1], { width: 64, height: 48, kind: "png" });
        assert.deepStrictEqual(world.files.uploads[1]?.preview, preview);
        assert.strictEqual(world.files.uploads[0]?.status, "removing");
      }),
    );
  });

  it.effect(
    "says a file that changed on the disk needs adding again, with no Try again, and keeps Send off",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const ready = yield* waitForAll(world.draft, "ready", 1);
          const ids = draftIn(ready, world.draft)?.attachments.map(({ id }) => id) ?? [];
          writeTestFile(world.folder, "notes.txt", patternBytes(120, 3));
          yield* TestClock.adjust(uploadRefreshAgeMillis + uploadRefreshCheckMillis);
          const failed = yield* waitForAll(world.draft, "failed", 1);
          assert.deepInclude(draftIn(failed, world.draft)?.attachments[0], {
            problem: needsAddingAgainSentence,
            canRetry: false,
          });
          assert.isFalse(draftIn(failed, world.draft)?.canSend);
          yield* waitForServer(() => world.files.uploads[0]?.status === "removing");
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          assert.strictEqual(
            (yield* attachments.send(world.draft, "Late", ids, false)).outcome,
            "has-problems",
          );
          // Removed, the draft sends again.
          yield* attachments.remove(world.draft, ids[0] ?? "");
          assert.isUndefined(draftIn(yield* attachments.view, world.draft));
        }),
      );
    },
  );

  it.effect(
    "checks a send's files first: one past the age goes again, and the send waits for it",
    () => {
      const world = adaWorld();
      const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(100));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          // Started between two checks, so the send comes before the next one.
          yield* TestClock.adjust(uploadRefreshCheckMillis / 2);
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
          const ready = yield* waitForAll(world.draft, "ready", 1);
          const ids = draftIn(ready, world.draft)?.attachments.map(({ id }) => id) ?? [];
          yield* TestClock.adjust(uploadRefreshAgeMillis + 60 * 1000);
          assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
          const sent = yield* attachments.send(world.draft, "Just in time", ids, false);
          assert.strictEqual(sent.outcome, "waiting-for-files");
          yield* waitForMessages((view) =>
            (view.channel?.messages ?? []).some((message) => message.text === "Just in time"),
          );
          assert.strictEqual(world.files.uploads[0]?.status, "removing");
          assert.deepStrictEqual(sendBodies(world).at(-1)?.fileIds, [
            world.files.uploads[1]?.id ?? "",
          ]);
        }),
      );
    },
  );
});

/** Waits until `done` holds of the fake server, letting background work run. */
const waitForServer = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (done()) return true;
      yield* settle;
    }
    return false;
  }).pipe(
    Effect.flatMap((reached) =>
      reached
        ? Effect.void
        : Effect.die(new Error("The fake server never reached the expected state.")),
    ),
  );

/** The status of the upload named `name` on the fake server. */
const uploadNamed = (setup: AdaWorld, name: string) =>
  setup.files.uploads.find((upload) => upload.name === name);

describe("uploads nothing will send", () => {
  it.effect(
    "are removed at the next start after a crash, but never a queued message's files",
    () => {
      const world = adaWorld();
      // A server without the removal of unsent uploads: the record does it.
      world.files.settings.unsentRemoval = "missing";
      const queued = writeTestFile(world.folder, "queued.txt", patternBytes(10, 1));
      const leftover = writeTestFile(world.folder, "leftover.txt", patternBytes(10, 2));
      return Effect.gen(function* () {
        yield* run(world, (attachments) =>
          Effect.gen(function* () {
            yield* attachments.addFiles(world.draft, [
              { kind: "path", path: queued },
              { kind: "path", path: leftover },
            ]);
            const ready = yield* waitForAll(world.draft, "ready", 2);
            const [first] = draftIn(ready, world.draft)?.attachments ?? [];
            world.world.server.mode = "down";
            const sent = yield* attachments.send(world.draft, "Later", [first?.id ?? ""], false);
            assert.strictEqual(sent.outcome, "queued");
            // The app stops here, as in a crash: nothing is removed.
          }),
        );
        assert.deepStrictEqual(
          world.files.uploads.map((upload) => upload.status),
          ["ready", "ready"],
        );
        world.world.server.mode = "up";
        yield* run(world, () =>
          Effect.gen(function* () {
            // The leftover is removed; the queued message goes with its file.
            yield* waitForServer(() => uploadNamed(world, "leftover.txt")?.status === "removing");
            yield* waitForMessages((view) =>
              (view.channel?.messages ?? []).some(
                (message) => message.text === "Later" && message.files?.length === 1,
              ),
            );
            const sentUpload = uploadNamed(world, "queued.txt");
            assert.isNotNull(sentUpload?.messageId);
            assert.strictEqual(fileRequests(world, "DELETE", sentUpload?.id ?? "-").length, 0);
            // Nothing left to remove: nothing more is asked.
            yield* settleALot;
            assert.strictEqual(fileRequests(world, "DELETE", "").length, 1);
          }),
        );
      });
    },
  );

  it.effect(
    "are removed on the server at start-up, recorded or not, but never a draft's or a queued message's files",
    () => {
      const world = adaWorld();
      const queued = writeTestFile(world.folder, "queued.txt", patternBytes(10, 1));
      const leftover = writeTestFile(world.folder, "leftover.txt", patternBytes(10, 2));
      return Effect.gen(function* () {
        yield* run(world, (attachments) =>
          Effect.gen(function* () {
            yield* attachments.addFiles(world.draft, [
              { kind: "path", path: queued },
              { kind: "path", path: leftover },
            ]);
            const ready = yield* waitForAll(world.draft, "ready", 2);
            const [first] = draftIn(ready, world.draft)?.attachments ?? [];
            world.world.server.mode = "down";
            const sent = yield* attachments.send(world.draft, "Later", [first?.id ?? ""], false);
            assert.strictEqual(sent.outcome, "queued");
            // The app stops here, as in a crash: nothing is removed.
          }),
        );
        // An upload the server started whose answer never came back: no record names it.
        world.files.uploads.push({
          ...(world.files.uploads[0] ?? assert.fail("No upload")),
          id: crypto.randomUUID(),
          name: "unrecorded.txt",
          status: "uploading",
          pieces: new Map(),
        });
        world.world.server.mode = "up";
        // The queued message keeps waiting: the server is busy for sends.
        answerSendsWith(world.world.server, 503, { count: 1000 });
        const before = world.world.server.requests.length;
        yield* run(world, () =>
          Effect.gen(function* () {
            yield* waitForServer(
              () =>
                uploadNamed(world, "leftover.txt")?.status === "removing" &&
                uploadNamed(world, "unrecorded.txt")?.status === "removing",
            );
            yield* settleALot;
            // One call, keeping the queued message's file; no removal one by one.
            const calls = world.world.server.requests
              .slice(before)
              .filter((request) => request.path === unsentUploadsRemovePath);
            assert.deepStrictEqual(
              calls.map((call): unknown => JSON.parse(call.body ?? "{}")),
              [
                {
                  installationId: testInstallationId,
                  keep: [uploadNamed(world, "queued.txt")?.id],
                },
              ],
            );
            assert.strictEqual(uploadNamed(world, "queued.txt")?.status, "ready");
            // The record's own removal then asks about the leftover by its
            // id (already removed: done either way), never the queued file.
            yield* waitForServer(
              () =>
                fileRequests(world, "DELETE", uploadNamed(world, "leftover.txt")?.id ?? "-")
                  .length === 1,
            );
            assert.strictEqual(fileRequests(world, "DELETE", "").length, 1);
            // Only the queued message's record is left.
            assert.deepStrictEqual(
              (yield* (yield* Cache).openUploads(ada.id)).map((upload) => upload.fileId),
              [uploadNamed(world, "queued.txt")?.id],
            );
          }),
        );
      });
    },
  );

  it.effect(
    "removes a record by its id when the installation's id changed since, which the call cannot remove",
    () => {
      const world = adaWorld();
      const leftover = writeTestFile(world.folder, "leftover.txt", patternBytes(10, 2));
      return Effect.gen(function* () {
        yield* run(world, (attachments) =>
          Effect.gen(function* () {
            yield* attachments.addFiles(world.draft, [{ kind: "path", path: leftover }]);
            yield* waitForAll(world.draft, "ready", 1);
            // The app stops here, as in a crash: nothing is removed.
          }),
        );
        // Started under another id: an installation.json that could not be
        // kept gives a new one each run.
        const upload = uploadNamed(world, "leftover.txt") ?? assert.fail("No upload");
        world.files.uploads[world.files.uploads.indexOf(upload)] = {
          ...upload,
          installationId: crypto.randomUUID(),
        };
        yield* run(world, () =>
          Effect.gen(function* () {
            yield* waitForServer(() => uploadNamed(world, "leftover.txt")?.status === "removing");
            assert.strictEqual(fileRequests(world, "DELETE", upload.id).length, 1);
            yield* settleALot;
            assert.deepStrictEqual(yield* (yield* Cache).openUploads(ada.id), []);
          }),
        );
      });
    },
  );

  it.effect("asks again while some remain, a bounded number of times", () => {
    const world = adaWorld();
    world.files.settings.unsentRemovalsPerCall = 1;
    for (let index = 0; index < 8; index += 1) {
      world.files.uploads.push({
        id: crypto.randomUUID(),
        workspaceId: world.engine,
        channelId: world.general.id,
        uploaderId: ada.id,
        name: `crashed-${index}.txt`,
        installationId: testInstallationId,
        size: 1,
        width: null,
        height: null,
        pieceSize: filePieceSize,
        status: "ready",
        pieces: new Map(),
        kind: null,
        preview: null,
        media: null,
        durationMillis: null,
        pages: null,
        messageId: null,
      });
    }
    return run(world, () =>
      Effect.gen(function* () {
        yield* settleALot;
        const calls = world.world.server.requests.filter(
          (request) => request.path === unsentUploadsRemovePath,
        );
        assert.strictEqual(calls.length, unsentRemovalMaxCalls);
        assert.strictEqual(
          world.files.uploads.filter((upload) => upload.status === "removing").length,
          unsentRemovalMaxCalls,
        );
      }),
    );
  });

  it.effect(
    "asks again at the server's next answer after it could not reach it, then no more",
    () => {
      const world = adaWorld();
      world.files.settings.unsentRemovalDownNext = 1;
      const calls = () =>
        world.world.server.requests.filter((request) => request.path === unsentUploadsRemovePath)
          .length;
      return run(world, (_attachments, messages) =>
        Effect.gen(function* () {
          // The first could not reach the server; its next answer to the
          // account (a load, at start-up too) asked again.
          yield* messages.refresh;
          yield* waitForServer(() => calls() === 2);
          // Done to the end: further answers ask nothing more.
          yield* messages.refresh;
          yield* settleALot;
          assert.strictEqual(calls(), 2);
        }),
      );
    },
  );

  it.effect(
    "are removed on the server after a start whose answer was lost, asked again at most once per gap",
    () => {
      const world = adaWorld();
      const calls = () =>
        world.world.server.requests.filter((request) => request.path === unsentUploadsRemovePath)
          .length;
      const first = writeTestFile(world.folder, "first.txt", patternBytes(10, 1));
      const second = writeTestFile(world.folder, "second.txt", patternBytes(10, 2));
      return run(world, (attachments) =>
        Effect.gen(function* () {
          yield* waitForServer(() => calls() === 1);
          // The server starts the upload, but its answer never comes back.
          world.files.lostAnswers.push({ method: "POST", pathEnd: "/files" });
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: first }]);
          yield* waitForAttachments((view) => draftIn(view, world.draft)?.offline === true);
          yield* TestClock.adjust(firstSendRetryPause);
          yield* waitForAll(world.draft, "ready", 1);
          // The upload the app never learned of is removed; the one it holds is kept.
          yield* waitForServer(() => world.files.uploads[0]?.status === "removing");
          assert.strictEqual(calls(), 2);
          assert.strictEqual(world.files.uploads[1]?.status, "ready");
          // A second loss soon after waits for the gap before asking again.
          world.files.lostAnswers.push({ method: "POST", pathEnd: "/files" });
          yield* attachments.addFiles(world.draft, [{ kind: "path", path: second }]);
          yield* waitForAttachments((view) => draftIn(view, world.draft)?.offline === true);
          yield* TestClock.adjust(firstSendRetryPause);
          yield* waitForAll(world.draft, "ready", 2);
          yield* settleALot;
          assert.strictEqual(calls(), 2);
          assert.strictEqual(world.files.uploads[2]?.status, "uploading");
          yield* TestClock.adjust(lostStartRemovalGapMillis);
          // Asked at the server's next answer to the account.
          yield* (yield* Messages).refresh;
          yield* waitForServer(() => world.files.uploads[2]?.status === "removing");
          assert.strictEqual(calls(), 3);
          assert.deepStrictEqual(statusesIn(yield* attachments.view, world.draft), [
            "ready",
            "ready",
          ]);
        }),
      );
    },
  );

  it.effect("are removed when the person deletes the queued message that carried them", () => {
    const world = adaWorld();
    const paths = [1, 2].map((seed) =>
      writeTestFile(world.folder, `file-${seed}.txt`, patternBytes(10, seed)),
    );
    return run(world, (attachments, messages) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(
          world.draft,
          paths.map((filePath) => ({ kind: "path", path: filePath })),
        );
        const ready = yield* waitForAll(world.draft, "ready", 2);
        const ids = draftIn(ready, world.draft)?.attachments.map(({ id }) => id) ?? [];
        // The server refuses the message: it waits in the queue, not sent.
        answerSendsWith(world.world.server, 403);
        const sent = yield* attachments.send(world.draft, "Refused", ids, false);
        yield* waitForMessages((view) =>
          (view.channel?.unsent ?? []).some((row) => row.status === "not-sent"),
        );
        yield* settleALot;
        // Still needed by the queued message: kept.
        assert.strictEqual(fileRequests(world, "DELETE", "").length, 0);
        yield* messages.deleteUnsent(
          ada.id,
          world.engine,
          world.general.id,
          sent.clientMessageId ?? "",
        );
        yield* waitForServer(() =>
          world.files.uploads.every((upload) => upload.status === "removing"),
        );
      }),
    );
  });

  it.effect("are removed when the server refused the message for files it no longer holds", () => {
    const world = adaWorld();
    const paths = [1, 2].map((seed) =>
      writeTestFile(world.folder, `file-${seed}.txt`, patternBytes(10, seed)),
    );
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(
          world.draft,
          paths.map((filePath) => ({ kind: "path", path: filePath })),
        );
        const ready = yield* waitForAll(world.draft, "ready", 2);
        const ids = draftIn(ready, world.draft)?.attachments.map(({ id }) => id) ?? [];
        // The first was swept on the server; the second is still there.
        const swept = uploadNamed(world, "file-1.txt");
        if (swept !== undefined) swept.status = "removing";
        yield* attachments.send(world.draft, "Late", ids, false);
        yield* waitForMessages((view) =>
          (view.channel?.unsent ?? []).some((row) => row.status === "not-sent"),
        );
        // The message never sends them: the one left is removed too.
        yield* waitForServer(() => uploadNamed(world, "file-2.txt")?.status === "removing");
      }),
    );
  });

  it.effect("are all removed before a sign-out ends the session, drafts' and queued ones", () => {
    const world = adaWorld();
    const drafted = writeTestFile(world.folder, "drafted.txt", patternBytes(10, 1));
    const queued = writeTestFile(world.folder, "queued.txt", patternBytes(10, 2));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "path", path: queued },
          { kind: "path", path: drafted },
        ]);
        const ready = yield* waitForAll(world.draft, "ready", 2);
        const [first] = draftIn(ready, world.draft)?.attachments ?? [];
        answerSendsWith(world.world.server, 403);
        yield* attachments.send(world.draft, "Refused", [first?.id ?? ""], false);
        yield* waitForMessages((view) =>
          (view.channel?.unsent ?? []).some((row) => row.status === "not-sent"),
        );
        yield* (yield* Accounts).signOut(ada.id);
        assert.deepStrictEqual(
          world.files.uploads.map((upload) => upload.status),
          ["removing", "removing"],
        );
        // Asked with the token, before the session ended.
        const requests = world.world.server.requests;
        const signedOut = requests.findIndex((request) =>
          request.path.endsWith("/api/auth/sign-out"),
        );
        const lastRemoval = requests.findLastIndex((request) => request.method === "DELETE");
        assert.isAbove(signedOut, lastRemoval);
      }),
    );
  });

  it.effect("keep their record when the removal gets an answer that is not the server's", () => {
    const world = adaWorld();
    const filePath = writeTestFile(world.folder, "notes.txt", patternBytes(10));
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: filePath }]);
        const ready = yield* waitForAll(world.draft, "ready", 1);
        const [held] = draftIn(ready, world.draft)?.attachments ?? [];
        const fileId = uploadNamed(world, "notes.txt")?.id ?? "-";
        // A proxy's page, or a 500: the server may still hold the upload.
        world.files.faults.push({
          method: "DELETE",
          pathEnd: fileId,
          answer: { status: 500, body: "Oops" },
        });
        yield* attachments.remove(world.draft, held?.id ?? "");
        yield* waitForServer(() => fileRequests(world, "DELETE", fileId).length === 1);
        yield* settleALot;
        const records = yield* (yield* Cache).openUploads(ada.id);
        assert.deepStrictEqual(
          records.map((record) => record.fileId),
          [fileId],
        );
      }),
    );
  });

  it.effect("starts no upload of an account while it signs out", () => {
    const world = adaWorld();
    const first = writeTestFile(world.folder, "first.txt", patternBytes(10, 1));
    const late = writeTestFile(world.folder, "late.txt", patternBytes(10, 2));
    const removal = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    world.files.watchers.push(async (method) => {
      if (method === "DELETE") {
        reached.resolve();
        await removal.promise;
      }
    });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: first }]);
        yield* waitForAll(world.draft, "ready", 1);
        const signingOut = yield* Effect.forkChild((yield* Accounts).signOut(ada.id));
        yield* Effect.promise(() => reached.promise);
        // Added while the removals before the sign-out are out: never uploaded.
        yield* attachments.addFiles(world.draft, [{ kind: "path", path: late }]);
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        removal.resolve();
        yield* Fiber.join(signingOut);
        yield* settleALot;
        assert.strictEqual(fileRequests(world, "POST", "/files").length, 1);
        assert.isUndefined(uploadNamed(world, "late.txt"));
      }),
    );
  });
});

describe("what attachments log", () => {
  it.effect("names no file, path, id or byte, through failures too", () => {
    const world = adaWorld();
    const secretName = "secret-plans-7f3a.txt";
    const filePath = writeTestFile(world.folder, secretName, patternBytes(filePieceSize + 10));
    world.files.faults.push({
      method: "PUT",
      pathEnd: "/pieces/2",
      answer: { status: 500, body: {} },
    });
    world.files.faults.push({ method: "PUT", pathEnd: "/pieces/2", answer: "network" });
    return run(world, (attachments) =>
      Effect.gen(function* () {
        yield* attachments.addFiles(world.draft, [
          { kind: "path", path: filePath },
          { kind: "path", path: path.join(world.folder, "missing.txt") },
        ]);
        const failed = yield* waitForAll(world.draft, "failed", 1);
        yield* attachments.retry(
          world.draft,
          draftIn(failed, world.draft)?.attachments[0]?.id ?? "",
        );
        yield* waitForAll(world.draft, "waiting", 1);
        yield* TestClock.adjust(firstSendRetryPause);
        yield* waitForAll(world.draft, "ready", 1);
        const [upload] = world.files.uploads;
        assert.isAbove(logged.length, 0);
        for (const line of logged) {
          assert.notInclude(line, "secret-plans");
          assert.notInclude(line, world.folder);
          assert.notInclude(line, upload?.id ?? "-");
          assert.notInclude(line, world.token);
        }
      }),
    );
  });
});
