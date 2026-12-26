import { assert, describe, it } from "@effect/vitest";
import type { LiveNotice } from "@zeke/shared";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import { DateTime, Effect, Fiber, Layer, Logger, Random } from "effect";
import { TestClock } from "effect/testing";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, vi } from "vitest";
import { beingWrittenMillis, type DraftsChange } from "../src/draftsIpc.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { cacheFileName, draftFileName } from "../src/main/cache/cacheFiles.ts";
import { Channels } from "../src/main/channels/Channels.ts";
import { Drafts, DraftsListener, draftSavePause } from "../src/main/drafts/Drafts.ts";
import { makeDraftsIpcHandlers } from "../src/main/drafts/draftsIpc.ts";
import type { Live } from "../src/main/live/Live.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import { writePrivateFileSync } from "../src/main/privateFile.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { IpcChannel } from "../src/ipc.ts";
import {
  ada,
  grace,
  makeWorld,
  scheme,
  sealForTest,
  settle,
  waitForView,
} from "./accountsFakes.ts";
import { countCachedRows, makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installDraftRoutes } from "./draftsRoutes.ts";
import { liveLayer, makeLiveWorld, waitForLive, waitUntil } from "./liveFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  answerSendsWith,
  installMessageRoutes,
  makeMessagesWorld,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld, serverAddressOf, waitForWorkspaces } from "./workspacesFakes.ts";

/**
 * Drafts in the main process (`Drafts.ts`), over the fake server, the fake
 * room and real files: kept on the disk before anything else, brought in
 * line with the server in order, and gone with the sign-in or the workspace.
 */

// Counted, for what a round of saves costs the disk.
vi.mock("../src/main/privateFile.ts", async (original) => {
  const real = await original<typeof import("../src/main/privateFile.ts")>();
  return {
    ...real,
    writePrivateFileSync: vi.fn<typeof real.writePrivateFileSync>(real.writePrivateFileSync),
  };
});

type Services = Drafts | Live | Messages | Channels | Workspaces | Accounts | Cache;

const makeSetup = () => {
  const folder = makeCacheFolder();
  const world = makeWorld({ cache: Cache.layer({ folder, busyTimeoutMillis: 1 }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const server = installDraftRoutes(world.server);
  const accounts = [ada, grace].map((user) => ({
    ...user,
    encryptedToken: sealForTest(world.server.addSession(user)),
  }));
  world.file.contents = JSON.stringify({ version: 1, accounts });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "member"],
    [grace, "owner"],
  ]);
  const workspace = world.server.workspaces.find(({ id }) => id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const plan = messageRoutes.post(general, grace, "The plan");
  const box = {
    accountId: ada.id,
    workspaceId: engine,
    channelId: general.id,
    parentMessageId: null,
  };
  const inThread = { ...box, parentMessageId: plan.id };
  return { world, folder, messageRoutes, server, workspace, engine, box, inThread };
};
type Setup = ReturnType<typeof makeSetup>;

interface Heard {
  readonly changes: Array<DraftsChange>;
  readonly log: Array<string>;
  readonly say: (notice: LiveNotice) => void;
  /** The connection drops and comes back. */
  readonly reconnect: Effect.Effect<void>;
}

const middleRandom: Random.Random = { nextDoubleUnsafe: () => 0.5, nextIntUnsafe: () => 0 };

const settleALot = Effect.gen(function* () {
  for (let index = 0; index < 20; index += 1) yield* settle;
});
const pass = (millis: number) =>
  Effect.gen(function* () {
    yield* settleALot;
    yield* TestClock.adjust(millis);
    yield* settleALot;
  });

/** One run of the app over `setup`'s disk and server. */
const run = <A, E>(
  { world, engine }: Setup,
  use: (heard: Heard) => Effect.Effect<A, E, Services>,
  { offline = false } = {},
) => {
  const liveWorld = makeLiveWorld(world);
  const changes: Array<DraftsChange> = [];
  const log: Array<string> = [];
  const heard: Heard = {
    changes,
    log,
    say: (notice) => {
      for (const socket of liveWorld.room.openSockets(engine)) socket.notify(notice);
    },
    reconnect: Effect.gen(function* () {
      for (const socket of liveWorld.room.openSockets()) socket.close(1006);
      yield* pass(60_000);
      yield* waitUntil("connected again", () => liveWorld.room.openSockets(engine).length > 0);
      yield* settleALot;
    }),
  };
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(),
    scheme,
    fetch: world.server.fetch,
  });
  const listener = Layer.succeed(
    DraftsListener,
    DraftsListener.of({ changed: (change) => Effect.sync(() => changes.push(change)) }),
  );
  return Effect.gen(function* () {
    if (!offline) {
      yield* waitForView((view) => view.accounts.every(({ status }) => status === "signed-in"));
      yield* waitForWorkspaces((view) => view.accounts.every(({ status }) => status !== "loading"));
      yield* waitForChannels((view) => view.workspace?.status === "loaded");
      yield* waitForMessages((view) => view.channel?.status === "loaded");
      yield* waitForLive((view) => view.workspace?.connection === "connected");
    }
    yield* settleALot;
    return yield* use(heard);
  }).pipe(
    Effect.provide(
      Drafts.layer.pipe(
        Layer.provide([server, listener]),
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
      ),
    ),
    Effect.provideService(Random.Random, middleRandom),
    Effect.provide(
      Logger.layer([Logger.make(({ message }) => void log.push(JSON.stringify(message)))]),
    ),
    Effect.scoped,
  );
};

type Box = Setup["box"] | Setup["inThread"];

/** The drafts the window holds, by box: it gives each its id, as `windowDrafts.ts` does. */
const inWindow = new Map<string, string>();
const type = (box: Box, text: string, isLeft = true) =>
  Effect.gen(function* () {
    const key = draftKeyOf(box);
    const drafts = yield* Drafts;
    const shown = (yield* drafts.all).find((draft) => draftKeyOf(draft.box) === key);
    const draftId = inWindow.get(key) ?? shown?.draftId ?? crypto.randomUUID();
    const answer = yield* drafts.keep({ box, draftId, text, picked: [], isLeft });
    if (text === "" || answer === null || answer.draftId === null) {
      inWindow.delete(key);
    } else {
      inWindow.set(key, answer.draftId);
    }
    return { onDisk: answer?.onDisk === true };
  });
const keptIn = (box: Box) =>
  Effect.map(
    Effect.flatMap(Drafts, (drafts) => drafts.all),
    (all) => all.find((draft) => draftKeyOf(draft.box) === draftKeyOf(box)),
  );
const remove = (box: Box) =>
  Effect.gen(function* () {
    const { draftId = "", text = "" } = (yield* keptIn(box)) ?? {};
    inWindow.delete(draftKeyOf(box));
    yield* (yield* Drafts).remove({ box, draftId, text });
  });
const heldTexts = Effect.gen(function* () {
  return (yield* (yield* Drafts).all).map(({ text }) => text);
});
const onServer = ({ server }: Setup) => server.drafts.map(({ text }) => text);
const send = ({ box }: Setup, text: string) =>
  Effect.flatMap(Messages, (messages) =>
    Effect.suspend(() => {
      const draftId = inWindow.get(draftKeyOf(box)) ?? null;
      inWindow.delete(draftKeyOf(box));
      return messages.send(box.accountId, box.workspaceId, box.channelId, text, null, draftId);
    }),
  );
const draftFiles = ({ folder }: Setup) =>
  existsSync(folder)
    ? readdirSync(folder).filter((name) => /\.drafts\.json(\..+\.tmp)?$/.test(name))
    : [];
const onDisk = (setup: Setup) =>
  draftFiles(setup)
    .map((name) => path.join(setup.folder, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
const over = (draftId: string): LiveNotice => ({
  _tag: "MessageDraftChanged",
  draftId,
  updatedAt: null,
});
const savedAt = (draftId: string, updatedAt: string): LiveNotice => ({
  _tag: "MessageDraftChanged",
  draftId,
  updatedAt: DateTime.makeUnsafe(updatedAt),
});
const otherId = "11111111-1111-4111-8111-111111111111";

/** Another program holds the queue's file: nothing is written to it, or read; answers the release. */
const holdQueueFile = ({ folder }: Setup, against: "writing" | "reading" = "writing") => {
  const file = path.join(folder, cacheFileName(ada.id));
  if (against === "reading") {
    // An earlier run of the test still has it open: a lock on a copy in its place keeps out the next.
    for (const suffix of ["", "-wal"]) {
      copyFileSync(file + suffix, `${file}.copy`);
      renameSync(`${file}.copy`, file + suffix);
    }
    rmSync(`${file}-shm`, { force: true });
  }
  const raw = new DatabaseSync(file);
  if (against === "reading") {
    raw.exec("PRAGMA locking_mode = EXCLUSIVE;");
  }
  raw.exec("BEGIN EXCLUSIVE");
  raw.exec("UPDATE unsent_messages SET status = status");
  return () => {
    raw.exec("COMMIT");
    raw.close();
  };
};

afterEach(() => {
  inWindow.clear();
  removeCacheFolders();
});

describe("Drafts", () => {
  it.effect(
    "are on the disk before the call answers, and there after a restart, also offline",
    () =>
      Effect.gen(function* () {
        const setup = makeSetup();
        setup.world.server.mode = "down";
        yield* run(
          setup,
          () =>
            Effect.gen(function* () {
              assert.isTrue((yield* type(setup.box, "Half a thought", false)).onDisk);
              assert.include(onDisk(setup), "Half a thought");
            }),
          { offline: true },
        );
        yield* run(
          setup,
          () =>
            Effect.gen(function* () {
              assert.deepEqual(yield* heldTexts, ["Half a thought"]);
            }),
          { offline: true },
        );
        setup.world.server.mode = "up";
        yield* run(setup, () =>
          waitUntil("saved once online", () => onServer(setup).join() === "Half a thought"),
        );
      }),
  );

  it.effect("go to the server after a pause in the typing, or at once when the box is left", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          setup.server.calls.length = 0;
          for (const text of ["One", "One two", "One two three"]) {
            yield* type(setup.box, text, false);
            yield* pass(1_000);
          }
          assert.deepEqual(setup.server.calls, []);
          yield* pass(2_000);
          assert.deepEqual(setup.server.calls, ["save One two three"]);
          yield* type(setup.inThread, "A reply");
          yield* settleALot;
          assert.deepEqual(setup.server.calls, ["save One two three", "save A reply"]);
          assert.strictEqual(
            setup.server.drafts[1]?.parentMessageId,
            setup.inThread.parentMessageId,
          );
          // Emptied: gone there too, and blanks alone are no draft.
          yield* type(setup.box, "");
          yield* type(setup.inThread, "  ");
          yield* settleALot;
          assert.deepEqual(onServer(setup), []);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
      assert.strictEqual(draftSavePause, "2 seconds");
    }),
  );

  it.effect("follow another device's words, and its send", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say, changes }) =>
        Effect.gen(function* () {
          const { channelId, parentMessageId } = setup.box;
          const there = setup.server.save({
            id: otherId,
            channelId,
            parentMessageId,
            text: "From the phone",
          });
          say(savedAt(otherId, there.updatedAt));
          yield* pass(1_000);
          assert.deepEqual(yield* heldTexts, ["From the phone"]);
          assert.strictEqual(changes.at(-1)?.boxes[0]?.draft?.text, "From the phone");
          // Gone on with here: the same draft, under the id it has.
          yield* type(setup.box, "From the phone, and here");
          yield* settleALot;
          assert.deepEqual(
            setup.server.drafts.map(({ id, text }) => [id, text]),
            [[otherId, "From the phone, and here"]],
          );
          setup.server.end(otherId);
          say(over(otherId));
          yield* pass(1_000);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  it.effect("are read again, before anything is saved, when the connection comes back", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ reconnect }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "Sent from the phone meanwhile");
          yield* type(setup.inThread, "Sent there too, but changed here");
          yield* settleALot;
          setup.world.server.mode = "down";
          const [first, second] = setup.server.drafts;
          setup.server.end(first?.id ?? "");
          setup.server.end(second?.id ?? "");
          yield* type(setup.inThread, "Changed here since");
          // The draft is over, and nobody writes it any more by the time the server says so.
          yield* pass(beingWrittenMillis);
          setup.world.server.mode = "up";
          setup.server.calls.length = 0;
          yield* reconnect;
          assert.strictEqual(setup.server.calls[0], "list");
          assert.deepEqual(yield* heldTexts, []);
          assert.deepEqual(onServer(setup), []);
        }),
      );
    }),
  );

  it.effect("go on as a new draft when they turn out to be over while someone writes them", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "Being written");
          yield* settleALot;
          const first = setup.server.drafts[0]?.id ?? "";
          setup.server.end(first);
          yield* type(setup.box, "Being written on");
          yield* settleALot;
          assert.deepEqual(yield* heldTexts, ["Being written on"]);
          assert.deepEqual(onServer(setup), ["Being written on"]);
          assert.notStrictEqual(setup.server.drafts[0]?.id, first);
        }),
      );
    }),
  );

  it.effect("end with their message, and the next one waits until it is answered", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "Send this");
          yield* settleALot;
          const answer = Promise.withResolvers<void>();
          setup.server.hold = (call) => (call.startsWith("send") ? answer.promise : undefined);
          setup.server.calls.length = 0;
          assert.strictEqual(yield* send(setup, "Send this"), "queued");
          yield* settleALot;
          assert.deepEqual(yield* heldTexts, []);
          yield* type(setup.box, "The next one");
          yield* pass(10_000);
          assert.deepEqual(setup.server.calls, ["send with its draft"]);
          answer.resolve();
          yield* waitUntil("the next one saved", () => onServer(setup).join() === "The next one");
          assert.deepEqual(yield* heldTexts, ["The next one"]);
        }),
      );
    }),
  );

  it.effect("never come back when Zeke stops while their message waits, nor from an old list", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "Written, then sent offline");
          yield* settleALot;
          setup.world.server.mode = "down";
          assert.strictEqual(yield* send(setup, "Written, then sent offline"), "queued");
          yield* settleALot;
        }),
      );
      // The server still lists it: the message has not arrived.
      assert.lengthOf(setup.server.drafts, 1);
      setup.world.server.mode = "up";
      setup.server.calls.length = 0;
      const answer = Promise.withResolvers<void>();
      setup.server.hold = (call) => (call.startsWith("send") ? answer.promise : undefined);
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* pass(1_000);
          assert.include(setup.server.calls, "list");
          assert.deepEqual(yield* heldTexts, []);
          answer.resolve();
          yield* waitUntil("sent with its draft", () => setup.server.drafts.length === 0);
          assert.include(setup.server.calls, "send with its draft");
        }),
      );
    }),
  );

  it.effect("are deleted on the server with their unsent message, and with the bin", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const { accountId, workspaceId, channelId } = setup.box;
          const messages = yield* Messages;
          yield* type(setup.box, "Refused");
          yield* settleALot;
          answerSendsWith(setup.world.server, 403);
          yield* send(setup, "Refused");
          yield* waitForMessages(
            (view) => view.channel?.unsent.some(({ status }) => status === "not-sent") === true,
          );
          assert.lengthOf(setup.server.drafts, 1);
          const [unsent] = (yield* messages.view).channel?.unsent ?? [];
          yield* messages.deleteUnsent(
            accountId,
            workspaceId,
            channelId,
            unsent?.clientMessageId ?? "",
          );
          yield* settleALot;
          assert.deepEqual(onServer(setup), []);
          yield* type(setup.inThread, "Not this");
          yield* settleALot;
          yield* remove(setup.inThread);
          yield* settleALot;
          assert.deepEqual(onServer(setup), []);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
      assert.deepEqual(draftFiles(setup), []);
    }),
  );

  it.effect("stay on this computer with a server from before them, and nothing is said", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      setup.server.isOld = true;
      yield* run(setup, ({ log }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "Only here");
          yield* pass(60_000);
          yield* type(setup.box, "Still only here");
          yield* pass(60_000);
          assert.deepEqual(setup.server.calls, ["not known"]);
          assert.deepEqual(yield* heldTexts, ["Still only here"]);
          assert.isNull((yield* (yield* Messages).view).notice);
          assert.deepEqual(
            log.filter((line) => line.toLowerCase().includes("draft")),
            [],
          );
          assert.strictEqual(yield* (yield* Drafts).needsSaveAtQuit, false);
        }),
      );
      // Sent there: the old server takes the message and knows no draft.
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* send(setup, "Still only here");
          yield* settleALot;
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  for (const [status, tag] of [
    [403, "WorkspaceActionNotAllowed"],
    [404, "ChannelNotFound"],
    [409, "MessageDraftLimitReached"],
  ] as const) {
    it.effect(`stay here after a refusal (${status}), not asked again until they change`, () =>
      Effect.gen(function* () {
        const setup = makeSetup();
        yield* run(setup, () =>
          Effect.gen(function* () {
            setup.server.refuseSaves = { status, tag };
            setup.server.calls.length = 0;
            yield* type(setup.box, "Refused");
            yield* pass(60_000);
            assert.deepEqual(setup.server.calls, ["save Refused"]);
            assert.deepEqual(yield* heldTexts, ["Refused"]);
            setup.server.refuseSaves = undefined;
            yield* type(setup.box, "Refused no more");
            yield* settleALot;
            assert.deepEqual(onServer(setup), ["Refused no more"]);
          }),
        );
      }),
    );
  }

  it.effect("are tried again after a passing failure, ever less often", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          setup.server.refuseSaves = { status: 503, tag: "Unavailable" };
          yield* type(setup.box, "Later");
          yield* pass(60_000);
          const tries = setup.server.calls.filter((call) => call === "save Later").length;
          assert.isAtLeast(tries, 2);
          assert.isAtMost(tries, 5);
          setup.server.refuseSaves = undefined;
          yield* pass(5 * 60_000);
          assert.deepEqual(onServer(setup), ["Later"]);
        }),
      );
    }),
  );

  it.effect("go from the disk with the sign-out of their account alone", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ changes }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "Ada's words");
          yield* type({ ...setup.box, accountId: grace.id }, "Grace's words");
          assert.lengthOf(draftFiles(setup), 2);
          for (const name of draftFiles(setup)) {
            const contents = readFileSync(path.join(setup.folder, name), "utf8");
            assert.notStrictEqual(contents.includes("Ada"), contents.includes("Grace"));
          }
          yield* (yield* Accounts).signOut(ada.id);
          assert.notInclude(onDisk(setup), "Ada's words");
          assert.include(onDisk(setup), "Grace's words");
          assert.isNull(changes.at(-1)?.boxes[0]?.draft);
          // The window's last call for a box that was on screen brings nothing back.
          assert.isFalse((yield* type(setup.box, "Ada's words, late")).onDisk);
          assert.notInclude(onDisk(setup), "Ada's");
          assert.deepEqual(yield* heldTexts, ["Grace's words"]);
        }),
      );
    }),
  );

  it.effect("go from the disk when the person leaves the workspace, and don't come back", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "In a workspace left");
          yield* settleALot;
          setup.workspace.roles.delete(ada.id);
          yield* (yield* Workspaces).refresh;
          yield* waitUntil("the drafts gone", () => !onDisk(setup).includes("workspace left"));
          yield* type(setup.box, "In a workspace left, late");
          assert.notInclude(onDisk(setup), "workspace left");
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  it.effect("are saved on the server as Zeke quits, within a bound", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const drafts = yield* Drafts;
          assert.strictEqual(yield* drafts.needsSaveAtQuit, false);
          yield* type(setup.box, "Typed just before", false);
          assert.strictEqual(yield* drafts.needsSaveAtQuit, true);
          yield* drafts.saveNow;
          assert.deepEqual(onServer(setup), ["Typed just before"]);
          assert.strictEqual(yield* drafts.needsSaveAtQuit, false);
        }),
      );
    }),
  );

  it.effect("open their channel, and their thread for a thread's", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const drafts = yield* Drafts;
          yield* drafts.open(setup.inThread);
          yield* waitForMessages(
            (view) => view.channel?.thread?.parentMessageId === setup.inThread.parentMessageId,
          );
          yield* drafts.open(setup.box);
          yield* waitForMessages(
            (view) =>
              view.channel?.channelId === setup.box.channelId && view.channel.thread === null,
          );
        }),
      );
    }),
  );

  it.effect(
    "never have a word in the log, whatever fails, nor act on a call that is not valid",
    () =>
      Effect.gen(function* () {
        const setup = makeSetup();
        yield* run(setup, ({ log }) =>
          Effect.gen(function* () {
            const handlers = yield* makeDraftsIpcHandlers;
            const secret = "Xylophone";
            for (const status of [400, 403, 409, 503]) {
              setup.server.refuseSaves = { status, tag: "InvalidWorkspaceRequest" };
              yield* handlers[IpcChannel.keepDraft]({
                box: setup.box,
                draftId: otherId,
                text: `${secret} ${status}`,
                picked: [],
                isLeft: true,
              });
              yield* pass(10_000);
            }
            assert.deepEqual(
              yield* handlers[IpcChannel.keepDraft]({ box: { accountId: 1 }, text: secret }),
              { onDisk: false, draftId: null },
            );
            yield* handlers[IpcChannel.deleteDraft](secret);
            assert.isAbove(log.length, 0);
            assert.notInclude(log.join("\n"), secret);
            assert.notInclude(log.join("\n"), setup.box.channelId);
            assert.deepEqual(yield* heldTexts, [`${secret} 503`]);
          }),
        );
      }),
  );
});

const isSave = (call: string) => call.startsWith("save");
const isSend = (call: string) => call.startsWith("send");
const queuedTexts = Effect.gen(function* () {
  return (yield* (yield* Cache).unsentMessages(ada.id)).map(({ text }) => text);
});

/** What went wrong elsewhere, or easily could: each keeps words, or keeps sent ones away. */
describe("Drafts, when things cross", () => {
  it.effect("ask one thing at a time in a workspace, also over a switch to another and back", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      const other = setup.world.server.addWorkspace("Compilers", [[ada, "owner"]]);
      yield* run(setup, () =>
        Effect.gen(function* () {
          const workspaces = yield* Workspaces;
          const slow = Promise.withResolvers<void>();
          setup.server.hold = (call) => (call === "save Slow" ? slow.promise : undefined);
          setup.server.calls.length = 0;
          yield* type(setup.box, "Slow");
          yield* settleALot;
          yield* workspaces.select(ada.id, other);
          yield* settleALot;
          yield* type(setup.box, "Slow, then newer");
          yield* workspaces.select(ada.id, setup.engine);
          yield* pass(5_000);
          assert.deepEqual(setup.server.calls.filter(isSave), ["save Slow"]);
          slow.resolve();
          yield* waitUntil(
            "the newer words last",
            () => onServer(setup).join() === "Slow, then newer",
          );
          assert.deepEqual(yield* heldTexts, ["Slow, then newer"]);
        }),
      );
    }),
  );

  it.effect(
    "follow other devices in a workspace that is not on screen, whose connection stays",
    () =>
      Effect.gen(function* () {
        const setup = makeSetup();
        const other = setup.world.server.addWorkspace("Compilers", [[ada, "owner"]]);
        yield* run(setup, ({ say }) =>
          Effect.gen(function* () {
            const workspaces = yield* Workspaces;
            yield* type(setup.box, "Here first");
            yield* settleALot;
            yield* workspaces.select(ada.id, other);
            yield* settleALot;
            const there = setup.server.save({
              id: setup.server.drafts[0]?.id ?? "",
              channelId: setup.box.channelId,
              parentMessageId: null,
              text: "From the phone meanwhile",
            });
            say(savedAt(there.id, there.updatedAt));
            yield* pass(1_000);
            assert.deepEqual(yield* heldTexts, ["From the phone meanwhile"]);
            yield* workspaces.select(ada.id, setup.engine);
            yield* pass(5_000);
            assert.deepEqual(yield* heldTexts, ["From the phone meanwhile"]);
          }),
        );
      }),
  );

  it.effect("are never on the disk half ended: an end and what replaces it are one write", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "First");
          yield* settleALot;
          setup.world.server.mode = "down";
          vi.mocked(writePrivateFileSync).mockClear();
          // Emptied and begun anew within one pause: the window tells of the new one alone.
          inWindow.clear();
          const first = (yield* keptIn(setup.box))?.draftId ?? "";
          yield* (yield* Drafts).keep({
            box: setup.box,
            draftId: otherId,
            text: "Second",
            picked: [],
            isLeft: false,
          });
          const writes = vi.mocked(writePrivateFileSync).mock.calls.map(([, contents]) => contents);
          assert.lengthOf(writes, 1);
          assert.include(writes[0], "Second");
          const { ended } = yield* (yield* Cache).drafts.of(ada.id);
          assert.deepEqual(
            ended.map(({ draftId }) => draftId),
            [first],
          );
          assert.include(writes[0], first);
        }),
      );
      setup.world.server.mode = "up";
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitUntil("replaced", () => onServer(setup).join() === "Second");
          assert.isTrue(setup.server.ended.size > 0);
        }),
      );
    }),
  );

  it.effect("leave the disk before their message leaves, whenever Zeke stopped", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "Sent");
          yield* settleALot;
          const held = (yield* (yield* Cache).drafts.of(ada.id)).drafts;
          setup.world.server.mode = "down";
          yield* send(setup, "Sent");
          yield* settleALot;
          // As if Zeke had stopped between queueing the message and taking its draft away.
          yield* (yield* Cache).drafts.change(ada.id, (book) => ({ ...book, drafts: held }));
          assert.include(onDisk(setup), "Sent");
        }),
      );
      setup.world.server.mode = "up";
      const onDiskAtSend: Array<string> = [];
      setup.server.hold = (call) => {
        if (call.startsWith("send")) onDiskAtSend.push(onDisk(setup));
        return undefined;
      };
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitUntil("sent", () => setup.server.drafts.length === 0);
          yield* pass(5_000);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
      assert.lengthOf(onDiskAtSend, 1);
      assert.notInclude(onDiskAtSend[0], "Sent");
    }),
  );

  it.effect("go out under their own id, not that of a draft that took their place", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "Mine");
          yield* settleALot;
          const there = setup.server.save({
            id: otherId,
            channelId: setup.box.channelId,
            parentMessageId: null,
            text: "Begun on the phone",
          });
          say(savedAt(otherId, there.updatedAt));
          yield* pass(1_000);
          // The box still shows the person's own words: one more key, and Enter at once.
          assert.strictEqual(yield* send(setup, "Mine!"), "queued");
          yield* pass(1_000);
          assert.deepEqual(onServer(setup), ["Begun on the phone"]);
          assert.deepEqual(yield* heldTexts, ["Begun on the phone"]);
        }),
      );
    }),
  );

  it.effect("go out under the id they have now, when their own was over", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "Sent from the phone");
          yield* settleALot;
          const first = setup.server.drafts[0]?.id ?? "";
          setup.server.end(first);
          say(over(first));
          yield* settleALot;
          const typed = { box: setup.box, picked: [], isLeft: true };
          const drafts = yield* Drafts;
          const answer = yield* drafts.keep({ ...typed, draftId: first, text: "And more here" });
          assert.notStrictEqual(answer?.draftId, first);
          yield* settleALot;
          assert.deepEqual(onServer(setup), ["And more here"]);
          // The window had not heard of the new id when Enter was pressed.
          inWindow.set(draftKeyOf(setup.box), first);
          yield* send(setup, "And more here");
          yield* pass(1_000);
          assert.deepEqual(onServer(setup), []);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  it.effect("stay out of a list the server made before their message arrived", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "Sent while the list is on its way");
          yield* settleALot;
          setup.world.server.mode = "down";
          yield* send(setup, "Sent while the list is on its way");
          yield* settleALot;
        }),
      );
      setup.world.server.mode = "up";
      const listed = Promise.withResolvers<void>();
      const sentIt = Promise.withResolvers<void>();
      setup.server.hold = (call) =>
        call === "list" ? sentIt.promise : call.startsWith("send") ? listed.promise : undefined;
      // The answer is made as it is asked for, and arrives after the message did.
      setup.server.listsEarly = true;
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitUntil("asked for the list", () => setup.server.calls.includes("list"));
          listed.resolve();
          yield* waitUntil("sent", () => setup.server.drafts.length === 0);
          yield* settleALot;
          sentIt.resolve();
          yield* pass(5_000);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  it.effect("deleted, never come back when the next message overtakes the delete", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const slow = Promise.withResolvers<void>();
          setup.server.hold = (call) =>
            call === "save Unwanted, still" ? slow.promise : undefined;
          yield* type(setup.box, "Unwanted");
          yield* settleALot;
          // A save on its way holds up the delete, and the message goes past both.
          yield* type(setup.box, "Unwanted, still");
          yield* settleALot;
          yield* remove(setup.box);
          yield* type(setup.box, "Wanted");
          yield* send(setup, "Wanted");
          yield* waitUntil("sent", () => setup.server.calls.includes("send with its draft"));
          slow.resolve();
          yield* pass(5_000);
          assert.deepEqual(onServer(setup), []);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  it.effect("the disk does not take are written once it does, with nothing else done", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const file = path.join(setup.folder, draftFileName(ada.id));
          // Nothing can be renamed over a folder that holds something.
          mkdirSync(path.join(file, "in the way"), { recursive: true });
          assert.isFalse((yield* type(setup.box, "On no disk")).onDisk);
          yield* pass(60_000);
          assert.deepEqual(onServer(setup), ["On no disk"]);
          rmSync(file, { recursive: true });
          yield* pass(10_000);
          assert.include(onDisk(setup), "On no disk");
        }),
      );
    }),
  );

  for (const status of [429, 503, 500]) {
    it.effect(`deleted, are asked for again after a ${status} that says nothing clear`, () =>
      Effect.gen(function* () {
        const setup = makeSetup();
        yield* run(setup, () =>
          Effect.gen(function* () {
            yield* type(setup.box, "Unwanted");
            yield* settleALot;
            setup.server.refuseDeletes = status;
            yield* remove(setup.box);
            yield* pass(1_000);
            assert.lengthOf(setup.server.drafts, 1);
          }),
        );
        // Not forgotten by a restart either.
        yield* run(setup, () =>
          Effect.gen(function* () {
            yield* pass(1_000);
            assert.deepEqual(yield* heldTexts, []);
            setup.server.refuseDeletes = undefined;
            yield* pass(5 * 60_000);
            assert.deepEqual(onServer(setup), []);
            assert.deepEqual(yield* heldTexts, []);
          }),
        );
      }),
    );
  }

  it.effect("follow the newest of two notices that arrive the wrong way round", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "Mine");
          yield* settleALot;
          const [mine] = setup.server.drafts;
          const id = mine?.id ?? "";
          const theirs = setup.server.save({
            id,
            channelId: setup.box.channelId,
            parentMessageId: null,
            text: "Newer, from the phone",
          });
          say(savedAt(id, theirs.updatedAt));
          say(savedAt(id, mine?.updatedAt ?? ""));
          yield* pass(1_000);
          assert.deepEqual(yield* heldTexts, ["Newer, from the phone"]);
        }),
      );
    }),
  );

  it.effect("stay when Delete meant the one before them", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say, changes }) =>
        Effect.gen(function* () {
          yield* type(setup.box, "On the row");
          yield* settleALot;
          const row = yield* keptIn(setup.box);
          const there = setup.server.save({
            id: otherId,
            channelId: setup.box.channelId,
            parentMessageId: null,
            text: "Took its place",
          });
          say(savedAt(otherId, there.updatedAt));
          yield* pass(1_000);
          const drafts = yield* Drafts;
          yield* drafts.remove({ box: setup.box, draftId: row?.draftId ?? "", text: "On the row" });
          // Nor newer words of the draft on the row; and the window hears that it is still there.
          changes.length = 0;
          yield* drafts.remove({ box: setup.box, draftId: otherId, text: "Older words of it" });
          assert.deepEqual(
            changes.map(({ boxes }) => boxes[0]?.draft?.text),
            ["Took its place"],
          );
          yield* pass(1_000);
          assert.deepEqual(yield* heldTexts, ["Took its place"]);
          assert.deepEqual(onServer(setup), ["Took its place"]);
          // Ended on the phone while they were typed on here: what goes on is another draft.
          setup.server.end(otherId);
          say(over(otherId));
          yield* settleALot;
          yield* drafts.keep({
            box: setup.box,
            draftId: otherId,
            text: "Typed on",
            picked: [],
            isLeft: true,
          });
          yield* drafts.remove({ box: setup.box, draftId: otherId, text: "Took its place" });
          yield* pass(1_000);
          assert.deepEqual(yield* heldTexts, ["Typed on"]);
        }),
      );
    }),
  );

  it.effect("refused for want of room, go once there is some", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say }) =>
        Effect.gen(function* () {
          setup.server.refuseSaves = { status: 409, tag: "MessageDraftLimitReached" };
          yield* type(setup.box, "One too many");
          yield* pass(5_000);
          assert.deepEqual(onServer(setup), []);
          // Another device sent or deleted one.
          setup.server.refuseSaves = undefined;
          say(over(otherId));
          yield* pass(1_000);
          assert.deepEqual(onServer(setup), ["One too many"]);
        }),
      );
    }),
  );

  it.effect("are in the file as their message while the queue's fails, and back in it once", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      const release = yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "One line");
          yield* settleALot;
          setup.world.server.mode = "down";
          const locked = holdQueueFile(setup);
          // Enter just after the last key: the message alone has the last words.
          assert.strictEqual(yield* send(setup, "One line, and the last"), "queued");
          assert.include(onDisk(setup), '"text":"One line, and the last"');
          assert.notInclude(onDisk(setup), '"text":"One line"');
          assert.deepEqual(yield* heldTexts, []);
          return locked;
        }),
      );
      release();
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            assert.deepEqual(yield* queuedTexts, ["One line, and the last"]);
            assert.deepEqual(yield* heldTexts, []);
            assert.notInclude(onDisk(setup), "One line");
          }),
        { offline: true },
      );
      setup.world.server.mode = "up";
      setup.server.calls.length = 0;
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* waitUntil("sent", () => setup.server.calls.includes("send with its draft"));
          yield* pass(5_000);
          assert.lengthOf(setup.server.calls.filter(isSend), 1);
          assert.deepEqual(yield* queuedTexts, []);
        }),
      );
    }),
  );

  it.effect("keep the second of two such messages when the server has the first", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      const release = yield* run(setup, () =>
        Effect.gen(function* () {
          const locked = holdQueueFile(setup);
          const answers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          let sends = 0;
          setup.server.hold = (call) => {
            if (!isSend(call)) return undefined;
            sends += 1;
            return answers[sends - 1]?.promise;
          };
          yield* type(setup.box, "Message one");
          yield* send(setup, "Message one");
          yield* type(setup.box, "Message two");
          yield* send(setup, "Message two");
          assert.include(onDisk(setup), "Message one");
          assert.include(onDisk(setup), "Message two");
          answers[0]?.resolve();
          yield* waitUntil("the second asked for", () => sends === 2);
          assert.notInclude(onDisk(setup), "Message one");
          assert.include(onDisk(setup), "Message two");
          assert.deepEqual(yield* heldTexts, []);
          return locked;
        }),
      );
      release();
      setup.world.server.mode = "down";
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            assert.deepEqual(yield* queuedTexts, ["Message two"]);
            assert.deepEqual(yield* heldTexts, []);
          }),
        { offline: true },
      );
    }),
  );

  it.effect("stay beside such a message when the next one still waits for its file", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      const release = yield* run(setup, () =>
        Effect.gen(function* () {
          setup.world.server.mode = "down";
          const locked = holdQueueFile(setup);
          yield* send(setup, "Message one");
          const answer = yield* (yield* Drafts).keep({
            box: setup.box,
            draftId: otherId,
            text: "A caption",
            picked: [],
            isLeft: false,
            waitsForFiles: true,
          });
          assert.deepEqual(answer, { onDisk: true, draftId: otherId });
          assert.include(onDisk(setup), "Message one");
          assert.include(onDisk(setup), "A caption");
          return locked;
        }),
      );
      release();
      yield* run(
        setup,
        () =>
          Effect.gen(function* () {
            assert.deepEqual(yield* queuedTexts, ["Message one"]);
            assert.deepEqual(yield* heldTexts, ["A caption"]);
            assert.notInclude(onDisk(setup), "Message one");
            assert.include(onDisk(setup), "A caption");
          }),
        { offline: true },
      );
    }),
  );

  it.effect("let go of a discarded message before the queue's file is written again", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const cache = yield* Cache;
          const queueRows = () => countCachedRows(setup.folder, ada.id, "unsent_messages");
          setup.world.server.mode = "down";
          const release = holdQueueFile(setup);
          yield* send(setup, "Message one");
          yield* send(setup, "Message two");
          yield* settleALot;
          const [first] = yield* cache.unsentMessages(ada.id);
          const write = vi.mocked(writePrivateFileSync);
          const reallyWrite = write.getMockImplementation();
          const seen: Array<{ readonly contents: string; readonly queueRows: number }> = [];
          write.mockImplementationOnce((file, contents) => {
            seen.push({ contents, queueRows: queueRows() });
            reallyWrite?.(file, contents);
          });
          release();
          assert.strictEqual(queueRows(), 0);
          yield* cache.deleteUnsent(ada.id, [first?.clientMessageId ?? ""]);
          // The drafts' file came first, while the queue's had nothing of it yet.
          assert.lengthOf(seen, 1);
          assert.strictEqual(seen[0]?.queueRows, 0);
          assert.notInclude(seen[0]?.contents, "Message one");
          assert.include(seen[0]?.contents, "Message two");
          // And it is cleared once the queue's has the rest.
          assert.strictEqual(queueRows(), 1);
          assert.notInclude(onDisk(setup), "Message two");
          assert.deepEqual(yield* queuedTexts, ["Message two"]);
        }),
      );
    }),
  );

  it.effect("no longer have a message its queue took after all, or that was discarded", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const cache = yield* Cache;
          setup.world.server.mode = "down";
          const release = holdQueueFile(setup);
          yield* send(setup, "Message one");
          yield* send(setup, "Message two");
          const [first] = yield* cache.unsentMessages(ada.id);
          yield* cache.deleteUnsent(ada.id, [first?.clientMessageId ?? ""]);
          assert.notInclude(onDisk(setup), "Message one");
          assert.include(onDisk(setup), "Message two");
          release();
          yield* pass(5_000);
          assert.notInclude(onDisk(setup), "Message two");
          assert.deepEqual(yield* queuedTexts, ["Message two"]);
        }),
      );
    }),
  );

  it.effect("waiting for their files are on the disk, and not saved on the server for it", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const drafts = yield* Drafts;
          const answer = yield* drafts.keep({
            box: setup.box,
            draftId: otherId,
            text: "With a large file",
            picked: [],
            isLeft: false,
            waitsForFiles: true,
          });
          assert.deepEqual(answer, { onDisk: true, draftId: otherId });
          assert.include(onDisk(setup), "With a large file");
          yield* pass(60_000);
          assert.deepEqual(setup.server.calls.filter(isSave), []);
        }),
      );
    }),
  );

  it.effect("the server has are on the disk as such at a quit, though the next save hangs", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const never = Promise.withResolvers<void>();
          const first = Promise.withResolvers<void>();
          setup.server.hold = (call) =>
            call === "save First"
              ? first.promise
              : call === "save Second"
                ? never.promise
                : undefined;
          yield* type(setup.box, "First");
          yield* type(setup.inThread, "Second");
          first.resolve();
          yield* waitUntil("the second asked", () => setup.server.calls.includes("save Second"));
          yield* settleALot;
          assert.match(onDisk(setup), /"text":"First"[^}]*"isAhead":true/);
          const drafts = yield* Drafts;
          assert.isTrue(yield* drafts.needsSaveAtQuit);
          const quitting = yield* Effect.forkChild(drafts.saveNow);
          yield* settleALot;
          // Nothing was waited for: the clock has not moved.
          assert.match(onDisk(setup), /"text":"First"[^}]*"isAhead":false/);
          assert.match(onDisk(setup), /"text":"Second"[^}]*"isAhead":true/);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(quitting);
          never.resolve();
        }),
      );
    }),
  );

  it.effect("are noted as over before their unsent message leaves the queue", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const { accountId, workspaceId, channelId } = setup.box;
          const cache = yield* Cache;
          const messages = yield* Messages;
          yield* type(setup.box, "Refused");
          yield* settleALot;
          answerSendsWith(setup.world.server, 403);
          yield* send(setup, "Refused");
          yield* waitForMessages(
            (view) => view.channel?.unsent.some(({ status }) => status === "not-sent") === true,
          );
          const queuedThen: Array<number> = [];
          yield* cache.drafts.follow((_accountId, before, after) =>
            after.ended.length > before.ended.length
              ? Effect.map(cache.unsentMessages(accountId), (queue) => {
                  queuedThen.push(queue.length);
                })
              : Effect.void,
          );
          const [unsent] = (yield* messages.view).channel?.unsent ?? [];
          yield* messages.deleteUnsent(
            accountId,
            workspaceId,
            channelId,
            unsent?.clientMessageId ?? "",
          );
          assert.deepEqual(queuedThen, [1]);
          assert.deepEqual(yield* cache.unsentMessages(accountId), []);
        }),
      );
    }),
  );

  it.effect("are not saved before the queue of unsent messages was read", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* type(setup.box, "First");
          yield* settleALot;
          setup.world.server.mode = "down";
          yield* send(setup, "First");
          yield* type(setup.box, "Second");
          yield* settleALot;
        }),
      );
      setup.world.server.mode = "up";
      setup.server.calls.length = 0;
      const release = holdQueueFile(setup, "reading");
      yield* run(setup, () =>
        Effect.gen(function* () {
          yield* pass(30_000);
          assert.deepEqual(setup.server.calls, []);
          release();
          yield* pass(5 * 60_000);
          assert.deepEqual(
            setup.server.calls.filter((call) => call !== "list"),
            ["send with its draft", "save Second"],
          );
          assert.deepEqual(onServer(setup), ["Second"]);
        }),
      );
    }),
  );

  it.effect("are never ended by a message or a notice that names another box's or account's", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say }) =>
        Effect.gen(function* () {
          const { accountId, workspaceId, channelId } = setup.box;
          yield* type(setup.inThread, "In the thread");
          yield* settleALot;
          const id = (yield* keptIn(setup.inThread))?.draftId ?? "";
          yield* (yield* Messages).send(accountId, workspaceId, channelId, "Hello", null, id);
          yield* settleALot;
          assert.include(setup.server.calls, "send");
          assert.deepEqual(yield* heldTexts, ["In the thread"]);
          assert.deepEqual(onServer(setup), ["In the thread"]);
          // Nor do words told under it for another box take it.
          const drafts = yield* Drafts;
          const words = { text: "Elsewhere", picked: [], isLeft: false };
          const answer = yield* drafts.keep({ box: setup.box, draftId: id, ...words });
          assert.notStrictEqual(answer?.draftId, id);
          assert.deepEqual((yield* heldTexts).toSorted(), ["Elsewhere", "In the thread"]);
          // Over for Ada, an id is not over for Grace.
          say(over(otherId));
          yield* settleALot;
          const graces = { ...setup.box, accountId: grace.id };
          const kept = yield* drafts.keep({ box: graces, draftId: otherId, ...words });
          assert.strictEqual(kept?.draftId, otherId);
        }),
      );
    }),
  );

  it.effect("ended elsewhere while the answer to their save is on its way go", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, ({ say }) =>
        Effect.gen(function* () {
          const answer = Promise.withResolvers<void>();
          setup.server.holdAnswer = answer.promise;
          yield* type(setup.box, "Sent from the phone at once");
          yield* waitUntil("saved", () => setup.server.drafts.length === 1);
          const [saved] = setup.server.drafts;
          setup.server.end(saved?.id ?? "");
          say(over(saved?.id ?? ""));
          yield* pass(1_000);
          answer.resolve();
          yield* pass(1_000);
          assert.deepEqual(yield* heldTexts, []);
        }),
      );
    }),
  );

  it.effect("go to the server in one write of the disk, however many they are", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      setup.world.server.mode = "down";
      const boxes = Array.from({ length: 20 }, () => ({
        ...setup.box,
        parentMessageId: crypto.randomUUID(),
      }));
      yield* run(
        setup,
        () => Effect.forEach(boxes, (box, index) => type(box, `Draft ${index}`), { discard: true }),
        { offline: true },
      );
      setup.world.server.mode = "up";
      vi.mocked(writePrivateFileSync).mockClear();
      yield* run(setup, () =>
        waitUntil("all saved", () => setup.server.drafts.length === boxes.length),
      );
      assert.lengthOf(vi.mocked(writePrivateFileSync).mock.calls, 1);
      assert.notInclude(onDisk(setup), '"isAhead":true');
    }),
  );

  it.effect("typed a moment ago do not go along with the save of another", () =>
    Effect.gen(function* () {
      const setup = makeSetup();
      yield* run(setup, () =>
        Effect.gen(function* () {
          const slow = Promise.withResolvers<void>();
          setup.server.hold = (call) => (call === "save Slow" ? slow.promise : undefined);
          setup.server.calls.length = 0;
          yield* type(setup.box, "Slow");
          yield* settleALot;
          yield* type(setup.inThread, "Half a w", false);
          slow.resolve();
          yield* pass(1_000);
          assert.deepEqual(setup.server.calls, ["save Slow"]);
          yield* type(setup.inThread, "Half a word", false);
          yield* pass(3_000);
          assert.deepEqual(setup.server.calls, ["save Slow", "save Half a word"]);
        }),
      );
    }),
  );
});
