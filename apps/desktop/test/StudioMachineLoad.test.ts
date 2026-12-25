import { assert, describe, it } from "@effect/vitest";
import type { StudioProvider, StudioScope } from "@zeke/shared";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { MachineReadings } from "../src/main/studio/MachineReadings.ts";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import type {
  RunnerSupervisorService,
  SupervisedStudioEvent,
} from "../src/main/studio/runnerSupervisorTypes.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { Studio, type StudioService } from "../src/main/studio/Studio.ts";
import { runFileDetailed } from "../src/main/studio/studioCodebases.ts";
import {
  StudioDirectories,
  type StudioDirectoriesService,
} from "../src/main/studio/StudioDirectories.ts";
import {
  StudioMachineLoad,
  StudioMachineLoadListener,
} from "../src/main/studio/StudioMachineLoad.ts";
import { makeStudioMachineLoadIpcHandlers } from "../src/main/studio/studioMachineLoadIpcHandlers.ts";
import type { LoadReading, ProcessMemory } from "../src/main/studio/studioMachineLoadRules.ts";
import { worktreesRootDir } from "../src/main/studio/studioWorktrees.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { sharedAgentServerId } from "../src/studio/sharedAgentServers.ts";
import {
  StudioMachineLoadIpcChannel,
  type StudioMachineWarning,
} from "../src/studioMachineLoadIpc.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  scopeOtherAccount,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

const gigabyte = 1_000_000_000;
const lowMemory: LoadReading = { level: "low", left: 20 };
const fineMemory: LoadReading = { level: "fine", left: 80 };

/** A Mac the test sets, and what was asked of it. */
const makeMac = () => {
  const mac = {
    memory: fineMemory as LoadReading | null,
    diskFree: (200 * gigabyte) as number | null,
    processes: Effect.succeed(null) as Effect.Effect<ReadonlyArray<ProcessMemory> | null>,
    folderBytes: (_folder: string): Effect.Effect<number | null> => Effect.succeed(0),
    readings: 0,
    listings: 0,
    measuredFolders: [] as Array<string>,
    told: [] as Array<StudioMachineWarning | null>,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(
      MachineReadings,
      MachineReadings.of({
        memory: Effect.sync(() => {
          mac.readings += 1;
          return mac.memory;
        }),
        diskFree: () => Effect.sync(() => mac.diskFree),
        processes: Effect.suspend(() => {
          mac.listings += 1;
          return mac.processes;
        }),
        folderBytes: (folder) =>
          Effect.suspend(() => {
            mac.measuredFolders.push(path.basename(folder));
            return mac.folderBytes(folder);
          }),
      }),
    ),
    Layer.succeed(
      StudioMachineLoadListener,
      StudioMachineLoadListener.of({
        changed: (warning) =>
          Effect.sync(() => {
            mac.told.push(warning);
          }),
      }),
    ),
  );
  return { mac, layer };
};

/** A service with only the members the test needs. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a call to any other member fails the test
const partOf = <Service>(members: Partial<Service>) => members as Service;

/** The service over a runner whose running threads the test counts. */
const makeWatched = () => {
  const { mac, layer } = makeMac();
  const state = {
    phase: "ready",
    epoch: 1,
    suspended: false,
    activeRunCount: 0,
    trackedPgidCount: 0,
  } as const;
  let running = 0;
  const followers = new Set<(event: SupervisedStudioEvent) => void>();
  const setRunning = (count: number) => {
    running = count;
    for (const follower of followers) {
      follower({ kind: "state_changed", state });
    }
  };
  const service = StudioMachineLoad.layer.pipe(
    Layer.provide([
      layer,
      Layer.succeed(
        RunnerSupervisor,
        partOf<RunnerSupervisorService>({
          activeRunCount: () => running,
          state: () => state,
          subscribe: (follower) => {
            followers.add(follower);
            return () => followers.delete(follower);
          },
        }),
      ),
      Layer.succeed(Studio, partOf<StudioService>({})),
      Layer.succeed(StudioStore, partOf<StudioStoreService>({})),
      Layer.succeed(StudioDirectories, partOf<StudioDirectoriesService>({ studioRoot: "/studio" })),
    ]),
  );
  return { mac, setRunning, service };
};

const polls = (count: number) => TestClock.adjust(count * 30_000);

describe("the low memory and disk warning", () => {
  it.effect("reads nothing while no thread runs, and stops once the last one ends", () => {
    const { mac, setRunning, service } = makeWatched();
    return Effect.gen(function* () {
      yield* polls(50);
      assert.strictEqual(mac.readings, 0);
      setRunning(1);
      setRunning(2);
      yield* polls(3);
      assert.strictEqual(mac.readings, 4);
      setRunning(0);
      yield* polls(50);
      assert.strictEqual(mac.readings, 4);
      assert.deepStrictEqual(mac.told, []);
    }).pipe(Effect.provide(service));
  });

  it.effect("appears once low memory lasts, and keeps reading until it clears", () => {
    const { mac, setRunning, service } = makeWatched();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      mac.memory = lowMemory;
      setRunning(1);
      yield* polls(1);
      assert.isNull(yield* load.warning);
      yield* polls(1);
      const warning = { memoryLow: true, diskFreeBytes: null, appearance: 1 };
      assert.deepStrictEqual(yield* load.warning, warning);

      // No thread runs now, but the line is up, so it is still followed until it clears.
      setRunning(0);
      mac.memory = fineMemory;
      yield* polls(3);
      assert.isNull(yield* load.warning);
      assert.deepStrictEqual(mac.told[0], warning);
      assert.isNull(mac.told.at(-1));

      const { readings } = mac;
      yield* polls(20);
      assert.strictEqual(mac.readings, readings);
    }).pipe(Effect.provide(service));
  });

  it.effect("does not add up readings from before a pause", () => {
    const { mac, setRunning, service } = makeWatched();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      mac.memory = lowMemory;
      setRunning(1);
      yield* polls(1);
      setRunning(0);
      yield* polls(10);
      setRunning(1);
      yield* polls(1);
      assert.isNull(yield* load.warning);
      yield* polls(1);
      assert.isNotNull(yield* load.warning);
    }).pipe(Effect.provide(service));
  });

  it.effect("stays dismissed until it gets worse, and a newer one is not dismissed unseen", () => {
    const { mac, setRunning, service } = makeWatched();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      mac.diskFree = 4 * gigabyte;
      setRunning(1);
      yield* polls(3);
      yield* load.dismiss(1);
      assert.isNull(mac.told.at(-1));
      yield* polls(20);
      assert.isNull(yield* load.warning);

      mac.diskFree = 1.9 * gigabyte;
      yield* polls(3);
      yield* load.dismiss(1);
      assert.deepStrictEqual(yield* load.warning, {
        memoryLow: false,
        diskFreeBytes: 1.9 * gigabyte,
        appearance: 2,
      });
    }).pipe(Effect.provide(service));
  });

  it.effect("is not dismissed any more once the Mac recovered, however short the runs", () => {
    const { mac, setRunning, service } = makeWatched();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const runFor = (count: number) =>
        Effect.gen(function* () {
          setRunning(1);
          yield* polls(count);
          setRunning(0);
          yield* polls(20);
        });
      mac.memory = lowMemory;
      mac.diskFree = 4 * gigabyte;
      setRunning(1);
      yield* polls(3);
      yield* load.dismiss(1);
      setRunning(0);
      yield* polls(20);
      // Still low: it is the same warning, whatever ran in between.
      yield* runFor(5);
      assert.isNull(yield* load.warning);
      const { readings } = mac;
      yield* polls(50);
      assert.strictEqual(mac.readings, readings, "nothing runs, so nothing is read");

      mac.memory = fineMemory;
      yield* runFor(0);
      mac.memory = lowMemory;
      setRunning(1);
      yield* polls(3);
      assert.deepStrictEqual(yield* load.warning, {
        memoryLow: true,
        diskFreeBytes: null,
        appearance: 2,
      });
    }).pipe(Effect.provide(service));
  });

  it.effect("goes on when a reading fails", () => {
    const { mac, setRunning, service } = makeWatched();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      mac.memory = null;
      mac.diskFree = null;
      setRunning(1);
      yield* polls(10);
      assert.isNull(yield* load.warning);
      mac.memory = lowMemory;
      yield* polls(3);
      assert.isNotNull(yield* load.warning);
    }).pipe(Effect.provide(service));
  });
});

/** The service over the real Studio, store and runner, with a fake Mac and fake agents. */
const makeWhole = (
  /** Stands in for the process groups the runner registered. */
  groupsOf: RunnerSupervisorService["processGroups"] | null = null,
) => {
  const { mac, layer } = makeMac();
  const harness = makeStudioHarness({
    adapters: () => [makeFakeAdapter(), makeFakeAdapter({ provider: "codex" })],
  });
  const supervisor = Layer.effect(
    RunnerSupervisor,
    Effect.map(RunnerSupervisor, (real) => ({
      ...real,
      processGroups: groupsOf ?? real.processGroups,
    })),
  );
  return {
    mac,
    harness,
    layer: StudioMachineLoad.layer.pipe(
      Layer.provide([layer, supervisor]),
      Layer.provideMerge(harness.layer),
    ),
  };
};

const newThread = (title: string) =>
  Effect.gen(function* () {
    const created = yield* (yield* Studio).createChat({ title });
    return created.ok ? created.data.chatId : yield* Effect.die(new Error(created.message));
  });

const startRunIn = (chatId: string, provider?: StudioProvider) =>
  Effect.gen(function* () {
    const started = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId: `req-${chatId}`,
      prompt: "Work",
      target: makeBaseTarget({ fakeScenario: "stall_for_cancel" }, provider),
    });
    return started.ok ? started.data.run.runId : yield* Effect.die(new Error(started.message));
  });

const makeWorktree = (scope: StudioScope, name: string) =>
  Effect.gen(function* () {
    const directories = yield* StudioDirectories;
    mkdirSync(path.join(worktreesRootDir(directories.scopeDir(scope)), name), { recursive: true });
  });

describe("what takes the most", () => {
  it.effect("lists this workspace's running threads by memory, never another's", () => {
    const { mac, harness, layer } = makeWhole();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const supervisor = yield* RunnerSupervisor;
      const mine = yield* newThread("Mine");
      yield* newThread("Resting");
      const mineRun = yield* startRunIn(mine);
      yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
      const theirRun = yield* startRunIn(yield* newThread("Other workspace's secret"));
      yield* waitForEffect(() =>
        Effect.sync(() => {
          const groups = supervisor.processGroups();
          return groups.has(mineRun) && groups.has(theirRun);
        }),
      );
      const pidOf = (runId: string) => supervisor.processGroups().get(runId)?.[0] ?? 0;
      const [minePid, theirPid] = [pidOf(mineRun), pidOf(theirRun)];
      mac.processes = Effect.succeed([
        { pid: minePid, parentPid: 1, groupId: minePid, bytes: 100 },
        { pid: 99_999_999, parentPid: minePid, groupId: 99_999_999, bytes: 50 },
        { pid: theirPid, parentPid: 1, groupId: theirPid, bytes: 700 },
      ]);
      const ofA = { resource: "memory", expectedScope: scopeA } as const;

      // Not the workspace on screen, so nothing of it is said.
      assert.isFalse((yield* load.use(ofA)).ok);
      assert.isFalse((yield* load.use({ ...ofA, expectedScope: scopeOtherAccount })).ok);

      yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
      const row = { chatId: mine, title: "Mine", shared: false };
      assert.deepStrictEqual(yield* load.use(ofA), { ok: true, data: [{ ...row, bytes: 150 }] });
      mac.processes = Effect.succeed(null);
      assert.deepStrictEqual(yield* load.use(ofA), { ok: true, data: [{ ...row, bytes: null }] });
    }).pipe(Effect.provide(layer));
  });

  it.effect("says when the memory is of an agent several threads share", () => {
    // Codex serves every thread from one process, which no run registers as its own.
    const { mac, layer } = makeWhole(() => new Map([[sharedAgentServerId("codex", "one"), [700]]]));
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const supervisor = yield* RunnerSupervisor;
      const codex = yield* newThread("In Codex");
      const claude = yield* newThread("Not in Codex");
      yield* startRunIn(claude);
      yield* startRunIn(codex, "codex");
      yield* waitForEffect(() => Effect.sync(() => supervisor.activeRunCount() === 2));
      mac.processes = Effect.succeed([
        { pid: 700, parentPid: 1, groupId: 700, bytes: 400 },
        { pid: 701, parentPid: 700, groupId: 701, bytes: 30 },
      ]);
      assert.deepStrictEqual(yield* load.use({ resource: "memory", expectedScope: scopeA }), {
        ok: true,
        data: [
          { chatId: codex, title: "In Codex", bytes: 430, shared: true },
          { chatId: claude, title: "Not in Codex", bytes: null, shared: false },
        ],
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists one process listing for everyone who asks while it runs", () => {
    const { mac, layer } = makeWhole();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const listed = Promise.withResolvers<null>();
      mac.processes = Effect.promise(() => listed.promise);
      const ask = load.use({ resource: "memory", expectedScope: scopeA });
      const asked = yield* Effect.forkChild(Effect.all([ask, ask, ask], { concurrency: 3 }));
      yield* waitForEffect(() => Effect.sync(() => mac.listings > 0));
      const late = yield* Effect.forkChild(ask);
      // Long enough for a second listing to have started.
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 30)));
      assert.strictEqual(mac.listings, 1);
      listed.resolve(null);
      yield* Fiber.joinAll([asked, late]);
      yield* ask;
      assert.strictEqual(mac.listings, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists worktrees by size, only this workspace's, and only when asked", () => {
    const { mac, harness, layer } = makeWhole();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const small = yield* newThread("Small");
      const big = yield* newThread("Big");
      yield* newThread("No worktree");
      yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
      const theirs = yield* newThread("Other workspace's secret");
      yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
      yield* makeWorktree(scopeA, small);
      yield* makeWorktree(scopeA, big);
      // Folders no thread of this workspace owns are never measured.
      yield* makeWorktree(scopeA, theirs);
      yield* makeWorktree(scopeB, theirs);
      assert.deepStrictEqual(mac.measuredFolders, []);

      mac.folderBytes = (folder) => Effect.succeed(path.basename(folder) === big ? 900 : 100);
      const ask = load.use({ resource: "disk", expectedScope: scopeA });
      const [answer, again] = yield* Effect.all([ask, ask], { concurrency: 2 });
      assert.deepStrictEqual(answer, {
        ok: true,
        data: [
          { chatId: big, title: "Big", bytes: 900, shared: false },
          { chatId: small, title: "Small", bytes: 100, shared: false },
        ],
      });
      // Asked twice at once, measured once.
      assert.deepStrictEqual(again, answer);
      assert.strictEqual(mac.measuredFolders.length, 2);
      assert.isFalse((yield* load.use({ resource: "disk", expectedScope: scopeB })).ok);
    }).pipe(Effect.provide(layer));
  });

  it.effect("says nothing of a workspace that is not on screen once it was measured", () => {
    const { mac, harness, layer } = makeWhole();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      yield* makeWorktree(scopeA, yield* newThread("Secret"));
      const measured = Promise.withResolvers<null>();
      mac.processes = Effect.promise(() => measured.promise);
      mac.folderBytes = () => Effect.promise(() => measured.promise);
      const ask = (resource: "memory" | "disk") => load.use({ resource, expectedScope: scopeA });
      const asked = yield* Effect.forkChild(
        Effect.all([ask("memory"), ask("disk")], { concurrency: 2 }),
      );
      yield* waitForEffect(() =>
        Effect.sync(() => mac.listings === 1 && mac.measuredFolders.length === 1),
      );
      yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
      const late = yield* Effect.forkChild(ask("disk"));
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 30)));
      measured.resolve(null);
      const answers = [...(yield* Fiber.join(asked)), yield* Fiber.join(late)];
      assert.deepStrictEqual(
        answers.map((answer) => (answer.ok ? "told" : answer.error)),
        ["scope_mismatch", "scope_mismatch", "scope_mismatch"],
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("answers with what it has once measuring takes too long, and stops the rest", () => {
    const { mac, layer } = makeWhole();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const slow = yield* newThread("Slow");
      const quick = yield* newThread("Quick");
      yield* makeWorktree(scopeA, slow);
      yield* makeWorktree(scopeA, quick);
      let stopped = false;
      const never = Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            stopped = true;
          }),
        ),
      );
      mac.folderBytes = (folder) => (path.basename(folder) === quick ? Effect.succeed(5) : never);
      const asked = yield* Effect.forkChild(load.use({ resource: "disk", expectedScope: scopeA }));
      yield* waitForEffect(() => Effect.sync(() => mac.measuredFolders.length === 2));
      yield* TestClock.adjust("15 seconds");
      assert.deepStrictEqual(yield* Fiber.join(asked), {
        ok: true,
        data: [
          { chatId: quick, title: "Quick", bytes: 5, shared: false },
          { chatId: slow, title: "Slow", bytes: null, shared: false },
        ],
      });
      assert.isTrue(stopped);
    }).pipe(Effect.provide(layer));
  });

  it.live("ends the programs still measuring when the app quits, and starts no more", () => {
    const { mac, layer } = makeWhole();
    return Effect.gen(function* () {
      const load = yield* StudioMachineLoad;
      const supervisor = yield* RunnerSupervisor;
      // More worktrees than are measured at once: ending one must not start the next.
      for (const title of ["One", "Two", "Three", "Four"]) {
        yield* makeWorktree(scopeA, yield* newThread(title));
      }
      const endings: Array<string> = [];
      const program = (name: string) =>
        runFileDetailed("/bin/sleep", ["30"]).pipe(
          Effect.as(null),
          Effect.onInterrupt(() => Effect.sync(() => endings.push(name))),
        );
      mac.processes = program("top");
      mac.folderBytes = () => program("du");
      yield* Effect.forkChild(load.use({ resource: "memory", expectedScope: scopeA }));
      yield* Effect.forkChild(load.use({ resource: "disk", expectedScope: scopeA }));
      yield* waitForEffect(() =>
        Effect.sync(() => mac.listings === 1 && mac.measuredFolders.length === 3),
      );
      // The quit waits for this (`ShutdownCoordinator`).
      yield* supervisor.shutdown(500);
      assert.deepStrictEqual(endings.toSorted(), ["du", "du", "du", "top"]);

      yield* load.use({ resource: "memory", expectedScope: scopeA });
      yield* load.use({ resource: "disk", expectedScope: scopeA });
      assert.strictEqual(mac.listings, 1);
      assert.strictEqual(mac.measuredFolders.length, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses a call it can't read", () => {
    const { layer } = makeWhole();
    return Effect.gen(function* () {
      const handlers = yield* makeStudioMachineLoadIpcHandlers;
      const use = handlers[StudioMachineLoadIpcChannel.getStudioMachineUse];
      assert.propertyVal(yield* use({ resource: "disk" }), "ok", false);
      assert.propertyVal(yield* use({ resource: "cpu", expectedScope: scopeA }), "ok", false);
      yield* handlers[StudioMachineLoadIpcChannel.dismissStudioMachineWarning]({});
    }).pipe(Effect.provide(layer));
  });
});

// Their output is read in `studioMachineLoadRules.test.ts`, wherever the tests run.
describe.runIf(process.platform === "darwin")("macOS's own programs", () => {
  it.live("answer with numbers that can be true", () =>
    Effect.gen(function* () {
      const readings = yield* MachineReadings;
      const folder = makeTempDir();
      writeFileSync(path.join(folder, "file"), Buffer.alloc(200_000, 1));
      const own = (yield* readings.processes)?.find(({ pid }) => pid === process.pid);
      assert.strictEqual(own?.parentPid, process.ppid);
      assert.isAbove((yield* readings.memory)?.left ?? 0, 0);
      assert.isAbove((yield* readings.diskFree(folder)) ?? 0, 0);
      assert.isAtLeast((yield* readings.folderBytes(folder)) ?? 0, 200_000);
      assert.isNull(yield* readings.folderBytes(path.join(folder, "gone")));
    }).pipe(Effect.provide(MachineReadings.mac)),
  );
});
