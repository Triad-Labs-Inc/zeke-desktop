import type { StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { ExtractionWorkerFactory } from "./studioLibraryIndexer.ts";

/** Long enough for the main process to answer the window and the runner between two batches. */
const pauseMillis = 25;
/** How often what changed is taken in; a search also does so first. */
const lookAgainMillis = 60_000;
/**
 * How long words of a replaced title may stay in the file. Cleaning up writes
 * the whole index again, and every new thread gets a better title once.
 */
const cleanUpReplacedMillis = 10 * 60_000;
const checkTimeoutMillis = 60_000;

/** Whether the index worker finds the file damaged. A check that can't be made says no. */
const isDamaged = (
  workerFactory: ExtractionWorkerFactory,
  searchFilePath: string,
): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const stop: Array<() => void> = [];
    const finish = (damaged: boolean) => {
      for (const each of stop.splice(0)) each();
      resume(Effect.succeed(damaged));
    };
    try {
      const worker = workerFactory();
      const timer = setTimeout(() => finish(false), checkTimeoutMillis);
      timer.unref();
      stop.push(
        () => clearTimeout(timer),
        worker.onMessage((answer) => {
          if (typeof answer === "object" && answer !== null && "searchFile" in answer) {
            finish(answer.searchFile === "damaged");
          }
        }),
        worker.onExit(() => finish(false)),
        worker.terminate,
      );
      worker.send({ id: 1, searchFilePath });
    } catch {
      finish(false);
    }
    return Effect.sync(() => {
      for (const each of stop.splice(0)) each();
    });
  });

const logged = <E extends { readonly _tag: string }>(work: Effect.Effect<void, E>) =>
  work.pipe(
    Effect.catch((error) =>
      Effect.logWarning(`Studio could not index what threads say: ${error["_tag"]}`),
    ),
  );

/**
 * Keeps the search over threads up to date while a scope is open. Checks an
 * index from an earlier start in the index worker, and starts it over when it
 * is damaged; then takes in older messages and later changes a few at a time
 * (`indexNextThreadMessages`). The index remembers how far it got, so it goes
 * on from there after a restart. Once it is up to date, words of what was
 * deleted are taken out of its file, all of a group of deletions at once.
 * Ends when the scope closes.
 */
export const keepThreadSearchUpToDate = (deps: {
  readonly store: Pick<
    StudioStoreService,
    | "cleanUpThreadSearch"
    | "indexNextThreadMessages"
    | "rebuildThreadSearch"
    | "takeUncheckedThreadSearchFile"
  >;
  readonly scope: StudioScope;
  readonly isScopeOpen: () => boolean;
  readonly workerFactory: ExtractionWorkerFactory;
}): Effect.Effect<void> => {
  const { store, scope, isScopeOpen, workerFactory } = deps;
  // Asked right before each call: the store would open a closed scope's database again.
  const check = Effect.gen(function* () {
    if (!isScopeOpen()) return;
    const file = yield* store.takeUncheckedThreadSearchFile(scope);
    if (file !== undefined && (yield* isDamaged(workerFactory, file)) && isScopeOpen()) {
      yield* Effect.logWarning("Studio's search index is damaged. It is being made again.");
      yield* store.rebuildThreadSearch(scope);
    }
  });
  const takeIn = Effect.gen(function* () {
    while (isScopeOpen() && (yield* store.indexNextThreadMessages(scope))) {
      yield* Effect.sleep(pauseMillis);
    }
  });
  const cleanUp = (onlyDeletions: boolean) =>
    Effect.gen(function* () {
      while (isScopeOpen() && (yield* store.cleanUpThreadSearch(scope, { onlyDeletions }))) {
        yield* Effect.sleep(pauseMillis);
      }
    });
  return Effect.gen(function* () {
    yield* logged(check);
    let sinceCleanUp = cleanUpReplacedMillis;
    while (isScopeOpen()) {
      yield* logged(takeIn);
      const isDue = sinceCleanUp >= cleanUpReplacedMillis;
      yield* logged(cleanUp(!isDue));
      sinceCleanUp = (isDue ? 0 : sinceCleanUp) + lookAgainMillis;
      yield* Effect.sleep(lookAgainMillis);
    }
  });
};
