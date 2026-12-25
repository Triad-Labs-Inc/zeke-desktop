import type { StudioScope } from "@zeke/shared";
import { Context, Effect, Fiber, Layer, type Scope } from "effect";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { sharedAgentServerProvider } from "../../studio/sharedAgentServers.ts";
import type { StudioAnswer } from "../../studioIpc.ts";
import type {
  StudioMachineUseRequest,
  StudioMachineWarning,
  StudioThreadUse,
} from "../../studioMachineLoadIpc.ts";
import { MachineReadings } from "./MachineReadings.ts";
import { RunnerSupervisor } from "./RunnerSupervisor.ts";
import { StudioStore } from "./store/StudioStore.ts";
import { Studio } from "./Studio.ts";
import { StudioDirectories } from "./StudioDirectories.ts";
import { studioStoreFailed } from "./studioCallParts.ts";
import {
  afterDismissal,
  afterPause,
  afterReading,
  diskReading,
  isShowing,
  memoryOfGroups,
  type ProcessMemory,
  quietTrack,
} from "./studioMachineLoadRules.ts";
import { scopeKeyOf } from "./studioProjection.ts";
import { worktreesRootDir } from "./studioWorktrees.ts";

/**
 * Warns the person when this Mac is seriously low on memory or disk while
 * Studio's threads run. It only warns: nothing here stops, slows or delays a
 * run, tells an agent, or sends anything off the computer.
 *
 * It reads slowly, and only while a thread runs or a warning is showing. What
 * each thread takes is measured only when the person opens the warning.
 */

export class StudioMachineLoadListener extends Context.Service<
  StudioMachineLoadListener,
  { readonly changed: (warning: StudioMachineWarning | null) => Effect.Effect<void> }
>()("@zeke/desktop/StudioMachineLoadListener") {}

const pollEvery = "30 seconds";
/** How long measuring every worktree may take before the rest are left out. */
const measureWorktreesWithin = "15 seconds";
const worktreesMeasuredAtOnce = 3;

type ThreadUses = StudioAnswer<ReadonlyArray<StudioThreadUse>>;

/** Runs work in `scope`; asked for again under the same key meanwhile, it waits for that run. */
const makeSharing = <A>(scope: Scope.Scope) => {
  const running = new Map<string, Fiber.Fiber<A>>();
  return {
    run: (key: string, work: Effect.Effect<A>): Effect.Effect<A> =>
      Effect.gen(function* () {
        const fiber = running.get(key) ?? (yield* Effect.forkIn(work, scope));
        running.set(key, fiber);
        return yield* Fiber.join(fiber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (running.get(key) === fiber) {
                running.delete(key);
              }
            }),
          ),
        );
      }),
    stop: Effect.suspend(() => Fiber.interruptAll(Array.from(running.values()))),
  };
};

const largestFirst = (threads: ReadonlyArray<StudioThreadUse>) => ({
  ok: true as const,
  data: threads.toSorted((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)),
});

const makeStudioMachineLoad = Effect.gen(function* () {
  const readings = yield* MachineReadings;
  const supervisor = yield* RunnerSupervisor;
  const listener = yield* StudioMachineLoadListener;
  const studio = yield* Studio;
  const store = yield* StudioStore;
  const directories = yield* StudioDirectories;
  const serviceScope = yield* Effect.scope;
  const runFork = Effect.runForkWith(yield* Effect.context());

  let memory = quietTrack;
  let disk = quietTrack;
  let appearance = 0;
  let polling = false;

  const warning = (): StudioMachineWarning | null =>
    isShowing(memory) || isShowing(disk)
      ? {
          memoryLow: isShowing(memory),
          diskFreeBytes: isShowing(disk) ? disk.left : null,
          appearance,
        }
      : null;

  const readOnce = Effect.gen(function* () {
    const [memoryNow, freeBytes] = yield* Effect.all(
      [readings.memory, readings.diskFree(directories.studioRoot)],
      { concurrency: 2 },
    );
    const before = { memory, disk };
    memory = afterReading(memory, memoryNow);
    disk = afterReading(disk, freeBytes === null ? null : diskReading(freeBytes));
    if (
      (isShowing(memory) && !isShowing(before.memory)) ||
      (isShowing(disk) && !isShowing(before.disk))
    ) {
      appearance += 1;
    }
    if (warning() !== null || isShowing(before.memory) || isShowing(before.disk)) {
      yield* listener.changed(warning());
    }
  });

  /** Whether to go on reading; answered and noted at once, so a run that starts next is not missed. */
  const keepsPolling = (): boolean => {
    if (supervisor.activeRunCount() > 0 || warning() !== null) {
      return true;
    }
    polling = false;
    memory = afterPause(memory);
    disk = afterPause(disk);
    return false;
  };

  const pollWhileNeeded = Effect.gen(function* () {
    while (keepsPolling()) {
      yield* readOnce;
      yield* Effect.sleep(pollEvery);
    }
  });

  const processesNow = makeSharing<ReadonlyArray<ProcessMemory> | null>(serviceScope);
  const worktreesNow = makeSharing<ThreadUses>(serviceScope);

  // The app's scope is not closed at a quit, and the timeouts end with the main process, so `top`
  // or `du` could go on without it. The quit waits for the runner's shutdown, which says so here.
  const isQuitting = () => ["shutting_down", "stopped"].includes(supervisor.state().phase);
  const unlessQuitting = <A>(reading: Effect.Effect<A | null>) =>
    Effect.suspend(() => (isQuitting() ? Effect.succeed(null) : reading));

  const unsubscribe = supervisor.subscribe(() => {
    if (isQuitting()) {
      runFork(Effect.all([processesNow.stop, worktreesNow.stop], { concurrency: 2 }));
    } else if (!polling && supervisor.activeRunCount() > 0) {
      polling = true;
      runFork(Effect.forkIn(pollWhileNeeded, serviceScope));
    }
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

  /** The threads and runs of the workspace on screen; refused for any other, so none is ever named. */
  const threadsOf = (expectedScope: StudioScope) =>
    studio.inActiveScope(expectedScope, (scope) =>
      Effect.all({ chats: store.listChats(scope), runs: store.listActiveRuns(scope) }).pipe(
        Effect.map((data) => ({ ok: true as const, data })),
        Effect.orElseSucceed(() => studioStoreFailed),
      ),
    );

  const memoryUse = (scope: StudioScope): Effect.Effect<ThreadUses> =>
    Effect.gen(function* () {
      const answer = yield* threadsOf(scope);
      if (!answer.ok) {
        return answer;
      }
      const processes = (yield* processesNow.run("top", unlessQuitting(readings.processes))) ?? [];
      const groups = supervisor.processGroups();
      const titles = new Map(answer.data.chats.map((chat) => [chat.chatId, chat.title]));
      return largestFirst(
        answer.data.runs
          .filter((run) => run.status !== "queued")
          .map((run) => {
            const own = groups.get(run.runId) ?? [];
            const shared =
              own.length > 0
                ? []
                : Array.from(groups).flatMap(([id, ids]) =>
                    sharedAgentServerProvider(id) === run.target.provider ? ids : [],
                  );
            return {
              chatId: run.chatId,
              title: titles.get(run.chatId) ?? "",
              bytes: memoryOfGroups(processes, [...own, ...shared]),
              shared: shared.length > 0,
            };
          }),
      );
    });

  const diskUse = (scope: StudioScope): Effect.Effect<ThreadUses> =>
    Effect.gen(function* () {
      const answer = yield* threadsOf(scope);
      if (!answer.ok) {
        return answer;
      }
      const root = worktreesRootDir(directories.scopeDir(scope));
      const folders = yield* Effect.tryPromise(() => readdir(root)).pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      const chats = answer.data.chats.filter(({ chatId }) => folders.includes(chatId));
      const measured = new Map<string, number | null>();
      yield* Effect.forEach(
        chats,
        ({ chatId }) =>
          unlessQuitting(readings.folderBytes(path.join(root, chatId))).pipe(
            Effect.map((bytes) => measured.set(chatId, bytes)),
          ),
        { concurrency: worktreesMeasuredAtOnce, discard: true },
      ).pipe(Effect.timeoutOption(measureWorktreesWithin));
      return largestFirst(
        chats.map(({ chatId, title }) => ({
          chatId,
          title,
          bytes: measured.get(chatId) ?? null,
          shared: false,
        })),
      );
    });

  return StudioMachineLoad.of({
    warning: Effect.sync(warning),
    dismiss: (seen) =>
      Effect.suspend(() => {
        if (seen !== appearance) {
          return Effect.void;
        }
        memory = afterDismissal(memory);
        disk = afterDismissal(disk);
        return listener.changed(null);
      }),
    use: ({ resource, expectedScope }) =>
      (resource === "memory"
        ? memoryUse(expectedScope)
        : worktreesNow.run(scopeKeyOf(expectedScope), diskUse(expectedScope))
      ).pipe(
        // Measuring takes a while, and the workspace on screen may be another one by now.
        Effect.flatMap((answer) =>
          answer.ok
            ? studio.inActiveScope(expectedScope, () => Effect.succeed(answer))
            : Effect.succeed(answer),
        ),
      ),
  });
});

export class StudioMachineLoad extends Context.Service<
  StudioMachineLoad,
  {
    /** What to say now; `null` while nothing is seriously low or the person dismissed it. */
    readonly warning: Effect.Effect<StudioMachineWarning | null>;
    /** Hides the warning of that appearance; a newer one the person has not seen stays. */
    readonly dismiss: (appearance: number) => Effect.Effect<void>;
    readonly use: (request: StudioMachineUseRequest) => Effect.Effect<ThreadUses>;
  }
>()("@zeke/desktop/StudioMachineLoad") {
  static readonly layer = Layer.effect(StudioMachineLoad, makeStudioMachineLoad);
}
