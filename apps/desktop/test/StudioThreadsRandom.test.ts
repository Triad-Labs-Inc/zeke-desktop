import { assert, it } from "@effect/vitest";
import {
  capPermissionMode,
  isTerminalRunStatus,
  permissionModeRank,
  type StudioPermissionMode,
  type StudioRun,
} from "@zeke/shared";
import { isThreadMessageFromPerson } from "@zeke/shared/studioState";
import { isStudioThreadStateOpen, isTracelessStudioRun } from "@zeke/shared/studioThreadProgress";
import { readStudioReport } from "@zeke/shared/studioThreadProgress";
import { studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Clock, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { afterEach } from "vitest";
import type { StartRunPayload } from "../src/main/studio/runnerSupervisorTypes.ts";
import {
  commitRunPayload,
  finalizeTracksAsInterrupted,
  type RunScopedRunnerPayload,
} from "../src/main/studio/runnerEventCommitter.ts";
import {
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioStore,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioDispatcher } from "../src/main/studio/studioDispatch.ts";
import { makeStudioLimitHolds } from "../src/main/studio/studioLimitHolds.ts";
import { makeStudioMailbox } from "../src/main/studio/studioMailbox.ts";
import {
  defaultProviderLimitTiming,
  StudioProviderLimits,
} from "../src/main/studio/studioProviderLimits.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { StudioRunScheduler } from "../src/main/studio/studioScheduler.ts";
import { makeMoveThread } from "../src/main/studio/studioMoveThread.ts";
import { makeStudioSendMessage } from "../src/main/studio/studioSendMessage.ts";
import { makeStopThreads } from "../src/main/studio/studioStopThreads.ts";
import {
  goOnRequestPrefix,
  hadAgent,
  pausedRunOf,
  tellingRunOf,
} from "../src/main/studio/studioWakeRules.ts";
import { growStudioThreadForest } from "../src/renderer/lib/studioThreadTree.ts";
import { listAsAgent } from "./studioListAsAgent.ts";
import { cleanupTempDirs, makeBaseTarget } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { noStudioWorkspace, runStudioSqlForTests } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Random orders of what can happen to threads inside threads, with the real
 * store, scheduler, dispatcher, mailbox and Stop, and a runner that does as it is
 * told. Some steps come while runs still start and end; whenever all is at rest: no run is
 * reported twice, nobody owes a report or lost one, Stop left nothing open inside
 * and took no message sent after it, no run of a thread the person stopped starts for less than
 * more work until they go on there or above it, no message reached a thread that may do more than
 * its sender, and the window counts what the store does. A run that completes though it was
 * being stopped counts as that, and one whose agent never had it leaves its thread stopped.
 * There are two trees, whose threads write to each other. No prompt contradicts
 * itself or what happened (`checkPrompt`). In the end everybody does what is asked
 * of them, and then nothing may wait any more, nor have waited for a report in vain. A thread
 * whose account is out of usage goes on by itself, is told of as open until then, wherever it was
 * moved, and stays stopped when it was stopped.
 */

/** Several, for one alone may never come to a rare order. */
const seeds = [
  20_261_226, 1, 77, 4_242, 1_029_547_745, 735_790_730, 1_228_840_886, 1_849_819_359, 1_555_513_740,
  51, 52,
];
/**
 * These also have AI accounts run out of usage (`limitSteps`), which would give the others an
 * order of their own again. `ZEKE_THREAD_SEEDS=1-300` runs others than these, both ways.
 */
const limitSeeds = [3, 8, 16, 19, 36, 212];
const sequencesToRun = ((): ReadonlyArray<{
  readonly seed: number;
  readonly hasLimits: boolean;
}> => {
  const [from, to] = (process.env.ZEKE_THREAD_SEEDS ?? "").split("-").map(Number);
  return from !== undefined && to !== undefined && from > 0
    ? Array.from({ length: to - from + 1 }, (_, index) => from + index).flatMap((seed) => [
        { seed, hasLimits: false },
        { seed, hasLimits: true },
      ])
    : [
        ...seeds.map((seed) => ({ seed, hasLimits: false })),
        ...limitSeeds.map((seed) => ({ seed, hasLimits: true })),
      ];
})();
const stepsEach = 14;

/** Mulberry32, as in `StudioMailboxRandom.test.ts`. */
const makePick = (start: number) => {
  let state = start;
  return <A>(items: ReadonlyArray<A>): A => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    const next = ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    return items[Math.floor(next * items.length)]!;
  };
};

const steps = [
  "finish",
  "finish",
  "finish",
  "finish",
  "finish inside",
  "fail",
  "ask",
  "reply",
  "look around",
  "look around",
  "take back",
  "send",
  "send inside",
  "write",
  "write",
  "write",
  "write across",
  "write inside",
  "near the limit",
  "past the limit",
  "keep going",
  "no more",
  "continue with mail",
  "more work",
  "start a thread",
  "start a thread",
  "start on its own",
  "move under",
  "move under",
  "move under a stopped tree",
  "subtree with a wider thread",
  "under a wider one in a narrower tree",
  "delete the one it told",
  "join two stopped apart",
  "make separate",
  "stop",
  "stop all",
  "stop the other tree",
  "stop one run",
  "stop as it ends",
  "stop twice",
  "agent stops",
  "agent stops and goes on",
  "agent stops and goes on",
  "answer as a thread",
  "settle",
  "reopen",
  "delete",
  "quit",
  "crash",
  "go on",
  "fill the slots",
  "free the slots",
  "free the slots",
  "send to main",
  "send to the other tree",
] as const;
const limitSteps = [
  "reach the limit",
  "reach the limit",
  "reach the limit inside",
  "reach the limit inside",
  "reach the limit inside",
  "reach the limit as it stops",
  "try now",
  "the limit ends",
  "the limit ends",
] as const;
type Step = (typeof steps)[number] | (typeof limitSteps)[number];
/** Where a sequence begins, so that rare situations come up often: the rest is chance. */
const openings: ReadonlyArray<ReadonlyArray<Step>> = [
  ["send", "start a thread", "start a thread", "start a thread"],
  ["send", "start a thread", "finish", "start a thread", "start a thread"],
  ["send", "start a thread", "start a thread", "ask", "start a thread", "stop all"],
  ["send", "start a thread", "finish", "start a thread", "crash", "stop all", "go on"],
  ["send", "start a thread", "finish", "start a thread", "crash", "settle", "settle"],
  // The person's message waits in a thread inside when all is stopped.
  ["send", "start a thread", "finish", "fill the slots", "send inside", "send inside", "stop all"],
  ["send", "start a thread", "crash", "fill the slots", "send to main", "send inside", "stop all"],
  ["send", "start a thread", "finish", "fill the slots", "send inside", "agent stops"],
  // Cut off, then stopped, and only then given more work.
  ["send", "start a thread", "crash", "stop all", "send to main", "more work", "finish"],
  // Messages among them, some to a thread that may do more, and the person asked about it all.
  ["send", "start a thread", "start a thread", "write", "write", "near the limit", "write"],
  ["send", "start a thread", "near the limit", "write", "finish", "stop all", "send to main"],
  ["send", "start a thread", "finish", "write", "near the limit", "finish", "no more", "finish"],
  ["send", "write across", "start a thread", "near the limit", "write across", "keep going"],
  // Stopped, and given more work or stopped again before that is over.
  ["send", "start a thread", "start a thread", "agent stops and goes on", "stop twice"],
  ["send", "start a thread", "finish", "start a thread", "stop twice", "send inside", "send"],
  // The person goes on in one inside, and those above it hear of that only with their word.
  ["send", "start a thread", "finish", "start a thread", "stop all", "send inside", "finish"],
  ["send", "start a thread", "near the limit", "write", "no more", "send inside", "finish"],
  ["send", "start a thread", "finish", "start a thread", "finish", "start a thread", "stop all"],
  // The main thread reads the question once its own turn is over.
  ["send", "start a thread", "ask", "ask", "answer as a thread", "settle", "finish"],
  ["send", "start a thread", "ask", "agent stops and goes on", "ask", "answer as a thread"],
  ...(["finish", "make separate", "stop"] as const).map((next): ReadonlyArray<Step> => [
    ...(["send", "start a thread", "ask", "ask", "answer as a thread"] as const),
    next,
  ]),
  // Threads on their own that come and go, while they or the ones around them are at work.
  ["send", "start on its own", "finish", "move under", "start a thread", "stop all"],
  ["send", "start a thread", "start a thread", "finish", "make separate", "finish", "move under"],
  ["send", "start a thread", "ask", "make separate", "reply", "move under", "finish"],
  ["send", "start a thread", "crash", "make separate", "send to main", "move under", "go on"],
  // Moved to where the person said Stop, by itself or on "Keep going?", with work and mail of its own.
  ["send", "start on its own", "stop all", "move under a stopped tree", "finish", "send to main"],
  [
    ...(["send", "start on its own", "start a thread", "near the limit", "write"] as const),
    ...(["no more", "move under a stopped tree", "write", "finish"] as const),
  ],
  // It may go there itself, but what is inside it may not.
  ["send", "start on its own", "start a thread", "start a thread", "subtree with a wider thread"],
  // The one it goes under may do as much, but not everything above that.
  ...(["start a thread", "start on its own"] as const).map((moves): ReadonlyArray<Step> => [
    ...(["send", "start a thread", "finish inside", moves] as const),
    "under a wider one in a narrower tree",
  ]),
  // Whom it told of its work goes, read or not, once it is under another.
  ...(["start a thread", "fill the slots", "fill the slots"] as const).map(
    (next): ReadonlyArray<Step> => [
      ...(["send", "start a thread", "start a thread", next, "finish inside"] as const),
      ...(["finish inside", "delete the one it told", "free the slots"] as const),
    ],
  ),
  // What one reported waits unread as its parent is stopped.
  ["send", "start a thread", "start a thread", "finish", "finish", "stop all", "send to main"],
];
/** The same for what comes of two trees, and of a Stop that meets the end of a run. */
const meetings: ReadonlyArray<ReadonlyArray<Step>> = [
  // One waits for the person's word on a message to the other tree, and that is stopped or goes.
  ...(["stop the other tree", "stop the other tree", "settle", "delete"] as const).map(
    (ends): ReadonlyArray<Step> => [
      "send to main",
      "start a thread",
      "write across",
      "past the limit",
      "write across",
      "finish inside",
      "finish",
      ends,
    ],
  ),
  ["send to the other tree", "start a thread", "send to main", "start a thread", "write across"],
  // One sees by itself that another is about to work, which then never does.
  ...(["finish", "look around"] as const).map((next): ReadonlyArray<Step> => [
    ...(["send to main", "start a thread", "finish inside", "fill the slots"] as const),
    ...(["send inside", "look around", "take back", next] as const),
  ]),
  // Separate threads the person stopped together come to be in one tree, and write again.
  ...(["write inside", "send inside"] as const).map((next): ReadonlyArray<Step> => [
    ...(["send to main", "send to the other tree", "start on its own", "write across"] as const),
    ...(["past the limit", "write across", "no more", "join two stopped apart"] as const),
    ...([next, "write inside", "write inside"] as const),
  ]),
  // The person writes in one inside, and it is stopped as that goes on.
  ...(["stop all", "stop all", "stop", "agent stops"] as const).map(
    (stops): ReadonlyArray<Step> => [
      "send to main",
      "start a thread",
      "finish inside",
      "send inside",
      stops,
    ],
  ),
  // Stopped for going on too long, let go on in one place, and more threads started in another.
  ...(["send inside", "send inside", "delete"] as const).map((next): ReadonlyArray<Step> => [
    "send to main",
    "start a thread",
    "start a thread",
    "past the limit",
    "write inside",
    "no more",
    next,
    "start a thread",
    "start a thread",
  ]),
];

const limitOpenings: typeof openings = [
  // The parent waits for one whose account is out of usage.
  ["send", "start a thread", "finish", "reach the limit inside", "the limit ends", "finish"],
  ["send", "start a thread", "start a thread", "reach the limit inside", "finish", "stop all"],
  ["send", "start a thread", "finish", "reach the limit inside", "stop all", "the limit ends"],
  ["send", "start a thread", "finish", "reach the limit inside", "make separate", "move under"],
  ["send", "start a thread", "finish", "reach the limit inside", "crash", "stop all"],
  ["send", "start a thread", "finish", "reach the limit inside", "quit", "the limit ends"],
  // What the person says there meanwhile fails, or is stopped.
  ["send", "start a thread", "finish", "reach the limit inside", "send inside", "fail", "finish"],
  ["send", "start a thread", "finish", "reach the limit inside", "send inside", "stop all"],
  // A main thread that reports woke is cut off, and then stopped.
  ["send", "start a thread", "finish", "finish", "reach the limit", "stop all", "the limit ends"],
  ["send", "start a thread", "reach the limit inside", "agent stops and goes on", "finish"],
  ["send", "start a thread", "reach the limit inside", "agent stops", "the limit ends"],
  ["send", "start a thread", "write", "near the limit", "reach the limit inside", "no more"],
];

const limitMeetings: typeof meetings = [
  // The person writes in one that waits for its account, and it is stopped as that goes on.
  ...(["stop all", "stop all", "stop all", "stop", "agent stops"] as const).map(
    (stops): ReadonlyArray<Step> => [
      "send to main",
      "start a thread",
      "reach the limit inside",
      "send inside",
      stops,
    ],
  ),
  // It is stopped in the very moment its account runs out.
  ["send to main", "start a thread", "finish", "reach the limit as it stops"],
  ["send to main", "start a thread", "start a thread", "reach the limit as it stops"],
  // Moved to where the person said Stop, or out of there, while it waits.
  ...(["the limit ends", "send to main", "finish"] as const).map((next): ReadonlyArray<Step> => [
    ...(["send to main", "start a thread", "reach the limit inside", "make separate"] as const),
    ...(["stop all", "move under a stopped tree", next] as const),
  ]),
  [
    ...(["send to main", "start a thread", "start a thread", "reach the limit inside"] as const),
    ...(["stop all", "make separate", "the limit ends", "move under"] as const),
  ],
  // The limit ends while others have the only slot, so it waits for that one now.
  [
    ...(["send to main", "start a thread", "start a thread", "reach the limit inside"] as const),
    ...(["fill the slots", "the limit ends", "quit"] as const),
  ],
  // Its parent waits as well, and may do less by the time it goes on.
  [
    ...(["send to main", "start a thread", "start a thread", "reach the limit inside"] as const),
    ...(["reach the limit inside", "subtree with a wider thread", "the limit ends"] as const),
  ],
];

const scopeKey = scopeKeyOf(scopeA);
const modes: ReadonlyArray<StudioPermissionMode> = ["supervised", "allow_edits", "full_access"];
/** What the person says, which an agent must quote to write outside its tree. */
const words = "Please go on with this";
const at = () => new Date().toISOString();
const state = () => ({
  phase: "ready" as const,
  epoch: 1,
  suspended: false,
  activeRunCount: 0,
  trackedPgidCount: 0,
});

/** What the runner has at work, by run. */
type Working = Map<string, string>;

/** Milliseconds a run takes to get its folder ready, so that things can happen meanwhile. */
const setUpMillis = [0, 0, 400];
/** Threads on their way out, which nothing may start again. */
const deleting = new Set<string>();
/** How a run ends that was told to stop: it may have been done already, or never have begun. */
const stopEnds = ["cancelled", "completed", "never had"] as const;
type RunEnd = "completed" | "failed" | (typeof stopEnds)[number];
const oneTick = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

const makeApp = (
  store: StudioStoreService,
  working: Working,
  pick: ReturnType<typeof makePick>,
  onPrompt: (command: StartRunPayload) => Effect.Effect<void>,
  /** With the run as it was before that, and nothing done since. */
  onEnd: (before: StudioRun, how: RunEnd, isLimited: boolean) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const directories = yield* StudioDirectories;
    const serviceScope = yield* Scope.make();
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    const limits = new StudioProviderLimits(() => "account", { ...limitTiming, now, elapsed: now });
    const scheduler = new StudioRunScheduler(limits);
    const projection = makeStudioProjection({
      store,
      listener: { changed: () => Effect.void, invalidated: () => Effect.void },
      getCurrentScope: () => scopeA,
      getVisibleChatId: () => null,
      isScopeOpen: () => true,
    });
    /** Runs told to stop, which have yet to end. */
    const stopping: Array<string> = [];
    const dispatcher = makeStudioDispatcher({
      store,
      workspace: noStudioWorkspace,
      directories,
      scheduler,
      projection,
      serviceScope,
      knownOpenScopes: new Map([[scopeKey, scopeA]]),
      gitBinary: null,
      isChatDeleting: (_scope, chatId) => deleting.has(chatId),
      onStoreError: () => {},
      onCheckoutReady: () => Effect.suspend(() => Effect.sleep(pick(setUpMillis))),
      supervisor: {
        start: Effect.void,
        state,
        waitUntilReady: () => Effect.succeed(true),
        dispatchRun: (_scope, command) =>
          Effect.gen(function* () {
            const { runId, chatId } = command;
            yield* onPrompt(command);
            working.set(runId, chatId);
            yield* commit({ _tag: "RunStarted", runId, startedAt: at() });
            return true;
          }),
        cancelRun: (runId) =>
          store.transitionRun(scopeA, { runId, to: "cancelling" }).pipe(
            // `stopThreads` did so already.
            Effect.ignore,
            Effect.andThen(Effect.sync(() => stopping.push(runId))),
            Effect.asVoid,
          ),
        forgetRun: (runId) => Effect.sync(() => working.delete(runId)).pipe(Effect.asVoid),
        decideApproval: () => Effect.die("No approvals here"),
        retireSessions: () => Effect.void,
      },
      mailbox: {
        takeFor: (entry) => mailbox.takeFor(entry),
        isWokenByAnswerAlone: (runId) => mailbox.isWokenByAnswerAlone(runId),
        handedOver: (runId) => mailbox.handedOver(runId),
        runEnded: (scope, ended) => mailbox.runEnded(scope, ended),
        threadStopped: (scope, chatId, runId) => mailbox.threadStopped(scope, chatId, runId),
        personSpoke: (scope, chatId) => mailbox.personSpoke(scope, chatId),
        personWentOn: (scope, chatId) => mailbox.personWentOn(scope, chatId),
        wakeWaiting: Effect.suspend(() => mailbox.wakeWaiting),
      },
      onPumped: Effect.suspend(() => limitHolds.pumped),
      limitHolds: {
        isPausedBeforeStart: (ended) => limitHolds.isPausedBeforeStart(ended),
        runEnded: (scope, detail) => limitHolds.runEnded(scope, detail),
        isPausedWork: (entry) => limitHolds.isPausedWork(entry),
        narrowedTarget: (entry) => limitHolds.narrowedTarget(entry),
      },
    });
    const mailbox = makeStudioMailbox({
      store,
      scheduler,
      dispatcher,
      projection,
      supervisor: { state, start: Effect.void },
      questions: { changed: () => Effect.void },
      talks: { changed: () => Effect.void, tellAgain: () => Effect.void },
      serviceScope,
      withScopeLock: (work) => work,
      isScopeOpen: () => true,
      isScopeReady: () => true,
      isChatDeleting: (_scope, chatId) => deleting.has(chatId),
      isGitBusy: () => Effect.succeed(false),
      goOnWithPaused: (scope, chatId) => limitHolds.goOnWithPaused(scope, chatId),
    });
    const limitHolds = makeStudioLimitHolds({
      store,
      scheduler,
      limits,
      dispatcher,
      supervisor: { state },
      serviceScope,
      withScopeLock: (work) => work,
      isScopeOpen: () => true,
      isChatDeleting: (_scope, chatId) => deleting.has(chatId),
      wakeThread: (scope, chatId) => mailbox.lookAgain(scope, chatId),
      isKeptByStop: (scope, chatId) => mailbox.isKeptByStop(scope, chatId),
      timing: { ...limitTiming, elapsed: now },
    });
    const { stop } = makeStopThreads({ store, dispatcher, mailbox, projection });
    const move = makeMoveThread({
      store,
      mailbox,
      isChatDeleting: () => false,
      showMoved: () => Effect.void,
    });

    const commit = (payload: RunScopedRunnerPayload) =>
      commitRunPayload(
        store,
        { scope: scopeA, runId: payload.runId, chatId: working.get(payload.runId)! },
        payload,
        undefined,
        limitHolds.isPaused,
      );
    /** As `studioSupervisorEvents.ts` does when a run ends. */
    const end = (runId: string, how: RunEnd, isLimited = false) =>
      Effect.gen(function* () {
        if (!working.has(runId)) return;
        const before = yield* store.getRun(scopeA, runId);
        const status = how === "never had" ? "cancelled" : how;
        if (status === "completed") {
          yield* commit({ _tag: "TextDelta", runId, delta: "Done", createdAt: at() });
        }
        const { detail } = yield* commit({
          _tag: "RunTerminal",
          runId,
          status,
          errorCode: status === "failed" ? "agent_failed" : null,
          errorMessage: null,
          finishedAt: at(),
          ...(how === "never had" ? { neverReachedAgent: true } : {}),
          ...(isLimited ? { limit: { resetsAt: null } } : {}),
        });
        working.delete(runId);
        if (before !== undefined) yield* onEnd(before, how, isLimited);
        if (detail?.kind === "run_finished") {
          limitHolds.runEnded(scopeA, detail);
          yield* mailbox.runEnded(scopeA, detail);
        }
        dispatcher.clearPendingFallbackReceipt(runId);
        scheduler.releaseActive(runId);
        yield* dispatcher.pumpScheduler;
      });

    /** Lets everything that goes on by itself come to rest. */
    const rest = Effect.gen(function* () {
      for (let calm = 0; calm < 2;) {
        const before = `${working.size}:${scheduler.countEndedByQuit(() => false)}`;
        yield* TestClock.adjust("20 seconds");
        yield* oneTick;
        const next = stopping.shift();
        if (next !== undefined) yield* end(next, pick(stopEnds));
        const isCalm =
          next === undefined &&
          scheduler.activeMatching(({ runId }) => scheduler.isStarting(runId)).length === 0 &&
          before === `${working.size}:${scheduler.countEndedByQuit(() => false)}`;
        calm = isCalm ? calm + 1 : 0;
      }
    });
    /** Lets things get only part of the way there. */
    const breathe = Effect.gen(function* () {
      yield* TestClock.adjust(pick(["1 millis", "300 millis", "600 millis"]));
      yield* oneTick;
      const next = pick([true, false]) ? stopping.shift() : undefined;
      if (next !== undefined) yield* end(next, pick(stopEnds));
    });
    return {
      dispatcher,
      mailbox,
      limitHolds,
      projection,
      scheduler,
      stop,
      move,
      end,
      rest,
      breathe,
      serviceScope,
    };
  });

/** Does something that may wait for a run to have started, or to have ended. */
const passingTime = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(work);
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("50 millis");
      yield* oneTick;
    }
    return yield* Fiber.join(fiber);
  });

/** Longer than any step, or a limit would seldom last until the next. */
const limitMillis = 60 * 60_000;
const limitTiming = { ...defaultProviderLimitTiming, pauseMillis: [limitMillis] };

/** What came up over all seeds. */
const seen = {
  reports: new Set(),
  heldBack: new Set(),
  stops: 0,
  deepest: 0,
  written: 0,
  refused: 0,
  toldAgain: 0,
  lookedAt: 0,
  asked: 0,
  /** Steps that did not wait for the one before to be over. */
  hurried: 0,
  waitedFor: 0,
  stoppedAlong: 0,
  toldOfStop: { person: 0, thread: 0, nobody: 0 },
  withoutOwnSetup: 0,
  answered: 0,
  waitsForPerson: 0,
  /** Runs the person typed inside a thread, by how they ended as that was stopped. */
  typedAndStopped: { completed: 0, "never had": 0 },
  /** Messages to another tree that waited for the person's word when their thread was stopped. */
  pausedAndStopped: 0,
  startedUnderStop: 0,
  started: 0,
  movedUnder: 0,
  movedOut: 0,
  movedUnderStop: 0,
  tooWide: 0,
  tooWideAbove: 0,
  oldParentGone: 0,
  joinedStopped: 0,
  keptApart: 0,
  /** Threads found waiting for a limit, in all, inside another, and moved meanwhile. */
  limited: 0,
  limitedInside: 0,
  limitedMoved: 0,
  limitedStopped: 0,
  /** Moved under one the person stopped, while it waited for a limit. */
  limitedUnderStop: 0,
  /** A limit ended the run as it was being stopped. */
  limitedAsStopped: 0,
  /** The person had typed in one that waits, and its agent never had that as it was stopped. */
  limitedAndNeverHad: 0,
  /** Runs found waiting for a slot whose limit was over. */
  limitOverInQueue: 0,
  wentOn: 0,
};

const pairOf = (one: string, other: string) => [one, other].toSorted().join(" ");
const namesIn = (line: string | undefined): ReadonlyArray<string> =>
  [...(line ?? "").matchAll(/"([^"]+)"/gu)].map(([, name = ""]) => name);

/** What a prompt says of other threads, apart from the messages in it. */
const readPrompt = (prompt: string) => {
  const lines = prompt.split("\n");
  const stoppedAlong = lines.filter((line) => line.includes("so they send no report: "));
  return {
    stoppedAlong: stoppedAlong.flatMap((line) => namesIn(line.split("no report: ")[1])),
    waitsFor: namesIn(lines.find((line) => line.startsWith("You still wait for "))),
    messages: [
      ...prompt.matchAll(/<thread_message id="([^"]+)" kind="(\w+)" from_thread="([^"]*)"/gu),
    ].map(([, id = "", kind = "", from = ""]) => ({ id, kind, from })),
    stoppedBy: prompt.includes("The person stopped the work this thread was on")
      ? ("person" as const)
      : prompt.includes("The thread above stopped the work this thread was on")
        ? ("thread" as const)
        : prompt.includes("The work this thread was on was stopped")
          ? ("nobody" as const)
          : null,
  };
};

it.effect.each(sequencesToRun)(
  "reports each piece of work once and leaves nobody waiting, whatever order things happen in: $seed, limits: $hasLimits",
  ({ seed, hasLimits }) => {
    const possible: ReadonlyArray<Step> = hasLimits ? [...steps, ...limitSteps] : steps;
    const beginnings = hasLimits ? [...openings, ...limitOpenings, ...limitOpenings] : openings;
    const encounters = hasLimits ? [...meetings, ...limitMeetings, ...limitMeetings] : meetings;
    const pick = makePick(seed);
    const sequences = hasLimits ? 12 : 20;
    deleting.clear();
    const harness = makeStudioHarness({ enabled: false });
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      const working: Working = new Map();
      const problems: Array<string> = [];
      /** Who stopped a thread last, when there was anything to stop. */
      const stoppedBy = new Map<string, "person" | "thread">();
      /** Who did before that: a Stop that a run at work was done before stopped nothing in it. */
      const stoppedBefore = new Map<string, "person" | "thread" | undefined>();
      const noteStop = (chatId: string, by: "person" | "thread", isEnding: boolean): void => {
        if (!isEnding) stoppedBefore.set(chatId, stoppedBy.get(chatId));
        stoppedBy.set(chatId, by);
      };
      /** Threads the person stopped, and has not gone on in, or above, since. */
      const stoppedByPerson = new Set<string>();
      /** Of those, the ones no other thread may write to: Stop on "Keep going?" for their tree. */
      const closedByPerson = new Set<string>();
      /** Two each that the person said Stop to, in separate trees then, and wrote in neither since. */
      const stoppedApart = new Map<string, readonly [string, string]>();
      const personGoesOn = (chatId: string) =>
        store.listChatDescendants(scopeA, chatId).pipe(
          Effect.map((inside) => {
            for (const [key, pair] of stoppedApart) {
              if (pair.includes(chatId)) stoppedApart.delete(key);
            }
            for (const each of [chatId, ...inside.map((chat) => chat.chatId)]) {
              stoppedByPerson.delete(each);
              closedByPerson.delete(each);
            }
          }),
        );
      /** Runs that waited for a limit at some time. */
      const everHeld = new Set<string>();
      /** Whom a prompt said its thread waits for, and when. */
      const waits: Array<{ readonly by: string; readonly on: string; readonly at: string }> = [];
      /** The same, kept whatever becomes of the threads. */
      const everWaited: typeof waits = [];

      const checkPrompt = (command: StartRunPayload) =>
        Effect.gen(function* () {
          const { chatId, runId, prompt, target } = command;
          const said = readPrompt(prompt);
          const complain = (what: string) =>
            problems.push(`${chatId}: ${what}\n${prompt.split("</zeke_instructions>").at(-1)}`);
          const sent = yield* store.listThreadMessages(scopeA, chatId);
          // What the person had queued before the Stop goes on after it.
          if ((yield* store.getRun(scopeA, runId))?.origin === "studio")
            yield* personGoesOn(chatId);
          if (stoppedByPerson.has(chatId)) {
            // Or their own words from before: an answer they gave is there to be read.
            const isMoreWork = sent.some(
              (message) =>
                message.deliveredRunId === runId &&
                (message.kind === "message" || isThreadMessageFromPerson(message)),
            );
            if (!isMoreWork) complain("It started, though the person stopped it");
          }
          for (const name of said.stoppedAlong) {
            if (said.waitsFor.includes(name)) complain(`${name} was stopped and is waited for`);
            const heldBack = sent.findLast(
              (each) =>
                each.kind === "report" && each.fromLabel === name && each.state === "cancelled",
            );
            const later = said.messages.find(
              ({ id, kind, from }) =>
                kind === "report" &&
                from === name &&
                sent.findIndex((each) => each.id === id) > sent.indexOf(heldBack!),
            );
            if (later !== undefined) complain(`${name} sends no report, beside its report`);
          }
          if (new Set(said.stoppedAlong).size < said.stoppedAlong.length) complain("Named twice");
          // As it took its messages: what is said of the others was read right after.
          const taken = sent.find(({ deliveredRunId }) => deliveredRunId === runId)?.deliveredAt;
          const read = taken ?? (yield* store.getRun(scopeA, runId))!.createdAt;
          for (const name of said.waitsFor) {
            waits.push({ by: chatId, on: name, at: read });
            everWaited.push({ by: chatId, on: name, at: read });
          }
          seen.stoppedAlong += said.stoppedAlong.length;
          seen.waitedFor += said.waitsFor.length;

          const chat = yield* store.getChat(scopeA, chatId);
          if (said.stoppedBy !== null) {
            seen.toldOfStop[said.stoppedBy] += 1;
            // Who it was went with the thread above.
            const who = said.stoppedBy === "nobody" ? undefined : said.stoppedBy;
            const isGiverGone = sent.some(
              (each) => each.kind === "brief" && each.fromChatId === null,
            );
            const mayNotKnow = chat?.parentChatId === null || isGiverGone;
            if (who === undefined ? !mayNotKnow : stoppedBy.get(chatId) !== who) {
              complain("Somebody else stopped it");
            }
          }
          const above = sent.filter(
            ({ kind, fromChatId, deliveredRunId }) =>
              kind === "message" && fromChatId === chat?.parentChatId && deliveredRunId === runId,
          );
          if (above.length > 0 && prompt.includes("has given you none since")) {
            complain("It was given work");
          }
          if (
            prompt.includes("Do not take that work up again") &&
            prompt.includes("Take that work up again")
          ) {
            complain("It may and may not go on");
          }

          const threadsAbove = yield* store.listChatAncestors(scopeA, chatId);
          const providers = threadsAbove.map(({ lastTarget }) => lastTarget?.provider);
          // On its own, or moved out, it still has its task from the agent that started it.
          const top = threadsAbove.at(-1) ?? chat;
          if (top !== undefined && top.spawnedByRunId !== null) {
            const startedBy = yield* store.getRun(scopeA, top.spawnedByRunId);
            if (startedBy !== undefined) providers.push(startedBy.target.provider);
          }
          const mustGoWithout =
            chat?.createdBy === "agent" &&
            target.options.permissionMode !== "full_access" &&
            providers.some((provider) => provider !== target.provider);
          if (mustGoWithout) seen.withoutOwnSetup += 1;
          if (mustGoWithout && command.withoutOwnSetup !== true) complain("Its own setup loads");
          if ((yield* store.getRun(scopeA, runId))?.origin === "delegation") {
            const mode = target.options.permissionMode;
            for (const each of [chat, ...threadsAbove]) {
              const most = each?.lastTarget?.options.permissionMode ?? mode;
              if (capPermissionMode(mode, most) !== mode) {
                complain(`It begins with ${mode}, and ${each?.chatId} has ${most}`);
              }
            }
          }
        }).pipe(Effect.orDie);
      const checkEnd = (before: StudioRun, how: RunEnd, isLimited: boolean) =>
        Effect.gen(function* () {
          const { chatId, origin } = before;
          if (before.status === "cancelling" && how === "completed") {
            const earlier = stoppedBefore.get(chatId);
            if (earlier === undefined) stoppedBy.delete(chatId);
            else stoppedBy.set(chatId, earlier);
          }
          // Only a Stop of the thread says when it came.
          const wasStopped = before.status === "cancelling" && before.finishedAt !== null;
          const chat = yield* store.getChat(scopeA, chatId);
          if (wasStopped && isLimited) seen.limitedAsStopped += 1;
          if (!wasStopped || chat?.status !== "active" || chat.parentChatId === null) return;
          if (origin === "studio" && (how === "completed" || how === "never had")) {
            seen.typedAndStopped[how] += 1;
          }
          const runs = yield* store.listRuns(scopeA, chatId);
          const isPausedBefore =
            pausedRunOf(
              runs.slice(
                0,
                runs.findIndex(({ runId }) => runId === before.runId),
              ),
            ) !== null;
          if (how === "never had" && origin === "studio" && isPausedBefore) {
            seen.limitedAndNeverHad += 1;
          }
          const now = (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
          const wrong =
            how === "completed"
              ? ["stopped"]
              : ["done", "waiting_for_threads", "not_started", "waiting_for_usage_limit", "failed"];
          if (now !== undefined && wrong.includes(now)) {
            problems.push(`${chatId}: ${how} as it was stopped, and is ${now}`);
          }
        }).pipe(Effect.orDie);
      let app = yield* makeApp(store, working, pick, checkPrompt, checkEnd);

      const restart = (isOrderly: boolean) =>
        Effect.gen(function* () {
          if (isOrderly) {
            const queued = app.scheduler.releaseQueued(app.limitHolds.staysQueued);
            yield* finalizeTracksAsInterrupted({
              store,
              tracks: [
                ...queued,
                ...Array.from(working, ([runId, chatId]) => ({ scope: scopeA, runId, chatId })),
              ],
              errorCode: "app_shutdown",
              errorMessage: "Zeke shut down.",
            });
          }
          working.clear();
          yield* Scope.close(app.serviceScope, Exit.void);
          yield* store.closeScope(scopeA);
          yield* store.openScope(scopeA);
          app = yield* makeApp(store, working, pick, checkPrompt, checkEnd);
          yield* app.limitHolds.scopeOpened(scopeA);
          yield* app.mailbox.scopeOpened(scopeA);
        });

      for (let sequence = 0; sequence < sequences; sequence += 1) {
        const target = makeBaseTarget();
        const { chatId: main } = yield* store.createChat(scopeA, {
          title: "Main",
          lastTarget: target,
        });
        /** The top of another tree, to write to and from. */
        const { chatId: outside } = yield* store.createChat(scopeA, {
          title: "Outside",
          lastTarget: target,
        });
        const made: Array<string> = [main, outside];
        /** What the run that wrote a message could do. */
        const writtenWith = new Map<string, StudioPermissionMode>();
        const log: Array<string> = [];
        waits.length = 0;
        everWaited.length = 0;
        /** The order of messages and Stops, and the last Stop that reached each thread. */
        let moment = 0;
        const sentAt = new Map<string, number>();
        const stopAt = new Map<string, number>();
        /** The thread each report that was not held back is for: no other ever gets it. */
        const reportFor = new Map<string, string>();
        const all = Effect.forEach(made, (chatId) => store.getChat(scopeA, chatId)).pipe(
          Effect.map((chats) => chats.filter((chat) => chat !== undefined)),
        );
        const active = all.pipe(
          Effect.map((chats) => chats.filter(({ status }) => status === "active")),
        );
        const pickRun = () => (working.size === 0 ? undefined : pick([...working]));

        const startThread = (runId: string, parentChatId?: string) =>
          Effect.gen(function* () {
            const id = `t${sequence}-${made.length}`;
            const chat = {
              chatId: id,
              spawnedByRunId: runId,
              title: id,
              lastTarget: target,
              brief: { body: "Work" },
            };
            const { brief } = yield* parentChatId === undefined
              ? store.createSeparateChat(scopeA, chat)
              : store.createChildChat(scopeA, { ...chat, parentChatId });
            made.push(id);
            if (parentChatId === undefined) seen.started += 1;
            else if (stoppedByPerson.has(parentChatId)) {
              stoppedByPerson.add(id);
              if (closedByPerson.has(parentChatId)) closedByPerson.add(id);
              seen.startedUnderStop += 1;
            }
            yield* app.mailbox.saved(scopeA, [brief]);
          }).pipe(
            // Its run was over or being stopped, or these threads have started enough.
            Effect.catchIf(
              (error) => error instanceof StudioInvalidInputError,
              () => Effect.void,
            ),
          );

        const say = (chatId: string) => {
          const permissionMode = pick(modes);
          const provider = pick(["claude-code", "claude-code", "codex"] as const);
          const chosen = makeBaseTarget(undefined, provider);
          return personGoesOn(chatId).pipe(
            Effect.andThen(
              app.dispatcher.startRun(scopeA, {
                chatId,
                clientRequestId: randomUUID(),
                prompt: words,
                target: { ...chosen, options: { ...chosen.options, permissionMode } },
              }),
            ),
          );
        };
        const write = (run: readonly [string, string], thread: string) =>
          Effect.gen(function* () {
            const id = `w${sequence}-${randomUUID()}`;
            const mode = (yield* store.getRun(scopeA, run[0]))?.target.options.permissionMode;
            const answer = yield* makeStudioSendMessage({
              store,
              mailbox: app.mailbox,
              isChatDeleting: () => false,
            }).sendMessage(
              {
                scope: scopeA,
                chatId: run[1],
                runId: run[0],
                callKey: id,
                isActive: () => true,
                canStillAct: () => true,
                deadlineAt: Number.MAX_SAFE_INTEGER,
              },
              { thread, message: "Look at this", askedFor: words },
            );
            const isApart = stoppedApart.has(pairOf(run[1], thread));
            assert.isFalse(answer.ok && isApart, `${run[1]} wrote to ${thread} in spite of Stop`);
            if (isApart) seen.keptApart += 1;
            if (!answer.ok) seen.refused += 1;
            else if (mode !== undefined) {
              writtenWith.set(id, mode);
              sentAt.set(id, (moment += 1));
            }
          });
        /** As if the threads had gone on for long without the person. */
        const comeNearTheLimit = (left: 0 | 1) =>
          Effect.sync(() => {
            const here = `IN (${made.map((id) => `'${id}'`).join(", ")})`;
            for (const sql of [
              `UPDATE thread_wakes SET runs = max(runs, ${studioTalkLimits.runsInTree - 2 * left})
              WHERE runs > 0 AND chat_id ${here}`,
              `UPDATE thread_wakes SET outside_runs = max(outside_runs, ${studioTalkLimits.runsInGroup - left})
              WHERE outside_runs > 0 AND chat_id ${here}`,
              `UPDATE thread_talks SET low_runs = max(low_runs, ${studioTalkLimits.rounds + 1 - 2 * left}),
                                     high_runs = max(high_runs, ${studioTalkLimits.rounds + 1 - 2 * left})
              WHERE low_chat_id ${here}`,
            ]) {
              runStudioSqlForTests(harness.storageRoot, scopeA, sql);
            }
          });
        const decideTalks = (decision: "keep_going" | "stop") =>
          Effect.gen(function* () {
            for (const { kind, threads } of yield* store.listPausedTalks(scopeA)) {
              // The word on one before it may have changed what this one asks.
              const isStillSo = (yield* store.listPausedTalks(scopeA)).some(
                (now) =>
                  now.kind === kind && JSON.stringify(now.threads) === JSON.stringify(threads),
              );
              if (!isStillSo) continue;
              seen.asked += 1;
              const chatIds = threads.map(({ chatId }) => chatId);
              if (decision === "stop" && kind !== "pair") {
                const inside =
                  kind === "tree" ? yield* store.listChatTree(scopeA, chatIds[0]!) : [];
                for (const each of inside) {
                  stoppedByPerson.add(each.chatId);
                  closedByPerson.add(each.chatId);
                }
                if (kind === "group") {
                  for (const one of chatIds) {
                    stoppedByPerson.add(one);
                    const own = (yield* store.listChatTree(scopeA, one)).map((each) => each.chatId);
                    for (const other of chatIds) {
                      if (!own.includes(other)) stoppedApart.set(pairOf(one, other), [one, other]);
                    }
                  }
                }
              }
              yield* app.mailbox.decideTalk(scopeA, { kind, chatIds, decision });
            }
          });
        const continueHeld = Effect.gen(function* () {
          for (const chatId of Object.keys(app.mailbox.heldMail(scopeA))) {
            yield* personGoesOn(chatId);
            yield* app.mailbox.personContinued(scopeA, chatId);
          }
        });

        const goOn = (chatId: string) =>
          Effect.gen(function* () {
            const run = (yield* store.listRuns(scopeA, chatId)).findLast(
              (each) => !isTracelessStudioRun(each),
            );
            if (run?.status !== "interrupted") return;
            yield* personGoesOn(chatId);
            yield* app.dispatcher.recoverRun(scopeA, {
              chatId,
              runId: run.runId,
              clientRequestId: randomUUID(),
              mode: "continue",
            });
          });
        const replyAll = Effect.gen(function* () {
          for (const question of yield* store.listOpenQuestionsForPerson(scopeA)) {
            if (question.fromChatId !== null) yield* personGoesOn(question.fromChatId);
            const answer = yield* store.answerQuestionAsPerson(scopeA, {
              questionId: question.id,
              body: "Yes",
            });
            yield* app.mailbox.saved(scopeA, [answer]);
          }
        });
        const openInside = (chatId: string) =>
          store
            .countThreadsInside(scopeA, [chatId])
            .pipe(Effect.map((counts) => counts.get(chatId)?.open ?? 0));
        const stop = (chatId: string, by: "person" | "thread") =>
          Effect.gen(function* () {
            const reached = [
              chatId,
              ...(yield* store.listChatDescendants(scopeA, chatId)).map((chat) => chat.chatId),
            ];
            const before = yield* store.describeThreads(scopeA, reached);
            for (const { status } of before.values()) {
              if (status === "waiting_for_usage_limit") seen.limitedStopped += 1;
            }
            for (const each of reached) {
              for (const message of yield* store.listThreadMessages(scopeA, each)) {
                const isPaused = message.state === "pending" && message.stateReason === "paused";
                if (!isPaused || message.toChatId !== each) continue;
                if (!reached.includes(message.fromChatId ?? each)) seen.pausedAndStopped += 1;
              }
            }
            for (const each of reached) {
              const { status = "done", inside } = before.get(each) ?? {};
              const hadWork =
                !["done", "settled", "stopped", "failed", "not_started"].includes(status) ||
                (inside?.open ?? 0) > 0;
              if (by === "person" && status !== "settled" && hadWork) stoppedByPerson.add(each);
              const isOpen = !["done", "settled", "stopped", "failed", "not_started"].includes(
                status,
              );
              // One that rests is stopped again only by the person, along with what is inside it.
              const isAgain = by === "person" && status === "stopped" && (inside?.open ?? 0) > 0;
              if (!isOpen && !isAgain) continue;
              const isEnding = (yield* store.listRuns(scopeA, each)).some(
                (run) => run.status === "cancelling",
              );
              // An agent's Stop takes nothing from the person's, while that is still under way.
              if (by === "person" || !isEnding || stoppedBy.get(each) !== "person") {
                noteStop(each, by, isEnding);
              }
            }
            seen.stops += (yield* app.stop(scopeA, chatId, by)).stoppedInside;
            moment += 1;
            for (const each of reached) stopAt.set(each, moment);
          });
        const giveWork = (run: readonly [string, string], toChatId: string) =>
          app.mailbox
            .send(scopeA, {
              fromChatId: run[1],
              fromRunId: run[0],
              toChatId,
              kind: "message",
              body: "This too",
            })
            .pipe(
              Effect.map(({ id }) => {
                sentAt.set(id, (moment += 1));
              }),
              // Its run was being stopped.
              Effect.catchIf(
                (error) => error instanceof StudioInvalidTransitionError,
                () => Effect.void,
              ),
            );
        const stopAndCheck = (chatId: string, by: "person" | "thread") =>
          Effect.gen(function* () {
            yield* stop(chatId, by);
            yield* app.rest;
            assert.strictEqual(yield* openInside(chatId), 0, "Something inside went on");
            const woken = app.scheduler.activeMatching((each) => each.chatId === chatId);
            for (const { runId } of woken) {
              const run = yield* store.getRun(scopeA, runId);
              assert.strictEqual(run?.origin, "studio", "It started again by itself");
            }
          });

        /** What a thread may do now or next, at most and at least. */
        const ranksOf = (chatId: string) =>
          Effect.gen(function* () {
            const chat = yield* store.getChat(scopeA, chatId);
            const runs = yield* store.listRuns(scopeA, chatId);
            return [
              chat?.lastTarget,
              ...runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.target),
            ].map((each) => permissionModeRank[each?.options.permissionMode ?? "supervised"]);
          });
        /** Refused when it would close a circle, or go inside a thread that may do less. */
        const move = (chatId: string, parentChatId: string | null) =>
          Effect.gen(function* () {
            const before = (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
            const isLimited = before === "waiting_for_usage_limit";
            const answer = yield* app.move(scopeA, chatId, parentChatId);
            if (!isLimited || !answer.ok || !answer.data.moved) return answer;
            seen.limitedMoved += 1;
            if (stoppedByPerson.has(parentChatId ?? "")) seen.limitedUnderStop += 1;
            return answer;
          }).pipe(
            Effect.tap((answer) =>
              Effect.gen(function* () {
                if (!answer.ok && answer.message.includes("has more access")) {
                  seen.tooWide += 1;
                  if (answer.message.includes(", which ")) seen.tooWideAbove += 1;
                }
                if (!answer.ok || !answer.data.moved || parentChatId === null) return;
                const inside = yield* store.listChatDescendants(scopeA, chatId);
                const moved = [chatId, ...inside.map((each) => each.chatId)];
                const above = yield* store.listChatAncestors(scopeA, chatId);
                const limits = yield* Effect.forEach(above, (each) => ranksOf(each.chatId));
                const most = Math.min(...limits.flat());
                for (const each of moved) {
                  assert.isAtMost(Math.max(...(yield* ranksOf(each))), most, `${each} is too wide`);
                }
                if (!stoppedByPerson.has(parentChatId)) return;
                seen.movedUnderStop += 1;
                for (const each of moved) {
                  stoppedByPerson.add(each);
                  if (closedByPerson.has(parentChatId)) closedByPerson.add(each);
                }
              }),
            ),
            Effect.map((answer) => {
              if (!answer.ok || !answer.data.moved) return;
              // Whom it reports to now is not who was told to wait for it.
              waits.splice(0, Infinity, ...waits.filter(({ on }) => on !== chatId));
              if (parentChatId === null) seen.movedOut += 1;
              else seen.movedUnder += 1;
            }),
            Effect.catchIf(
              (error) => error instanceof StudioInvalidInputError && error.reason === "cycle",
              () => Effect.void,
            ),
          );

        const deleteThread = (chatId: string) =>
          Effect.gen(function* () {
            deleting.add(chatId);
            yield* app.dispatcher.cancelMatchingRuns(
              (run) => run.chatId === chatId,
              "chat_deleted",
              false,
            );
            yield* app.mailbox.dropUnstarted(scopeA, chatId);
            const { sentToIt } = yield* store.deleteChat(scopeA, chatId);
            yield* app.mailbox.threadDeleted(scopeA, sentToIt);
            yield* app.mailbox.lookForAll(scopeA);
          });

        /** The steps count on these being there, and at the top. */
        const isTop = (chatId: string): boolean => chatId === main || chatId === outside;
        const act = (step: Step) =>
          Effect.gen(function* () {
            const run = pickRun();
            const threads = yield* active;
            const thread = threads.length === 0 ? undefined : pick(threads);
            const inside = threads.filter(({ parentChatId }) => parentChatId !== null);
            const leaving = inside.length === 0 ? undefined : pick(inside);
            /** At work in a thread inside another. */
            const inner = [...working].find(([, chatId]) =>
              inside.some((each) => each.chatId === chatId),
            );
            switch (step) {
              case "finish":
                if (run !== undefined) yield* app.end(run[0], "completed");
                return;
              case "finish inside":
                if (inner !== undefined) yield* app.end(inner[0], "completed");
                return;
              case "fail":
                if (run !== undefined) yield* app.end(run[0], "failed");
                return;
              case "ask": {
                // One inside, when there is one: only those have a thread above to ask.
                const fromRunId = (inner ?? run)?.[0];
                if (fromRunId === undefined) return;
                yield* store
                  .askQuestion(scopeA, {
                    id: randomUUID(),
                    fromRunId,
                    onlyPerson: pick([true, false, false]),
                    body: "Which one?",
                  })
                  .pipe(
                    Effect.flatMap((asked) =>
                      asked.kind === "asked"
                        ? app.mailbox.saved(scopeA, [asked.question])
                        : Effect.void,
                    ),
                  );
                return;
              }
              case "take back": {
                const queued = (yield* store.listActiveRuns(scopeA)).filter(
                  ({ status, origin }) => status === "queued" && origin === "studio",
                );
                if (queued.length === 0) return;
                const { runId, chatId } = pick(queued);
                // One that is getting ready is stopped, with what waits for its thread.
                const isBegun = app.scheduler.getActive(runId) !== undefined;
                yield* app.dispatcher.cancelRun(scopeA, { runId });
                if (isBegun) stopAt.set(chatId, (moment += 1));
                return;
              }
              case "look around": {
                // What it reads by itself, it goes by as much as by what it is given.
                if (run === undefined) return;
                const [runId, chatId] = run;
                if ((yield* store.getRun(scopeA, runId))?.status === "cancelling") return;
                const heldBack = yield* store.listHeldBackThreads(scopeA, runId);
                const isSilent = new Set(heldBack.map((each) => each.chatId));
                const children = yield* store.listChatChildren(scopeA, chatId);
                const read = new Date().toISOString();
                const listed = yield* listAsAgent(store, chatId);
                for (const child of children) {
                  const status = listed.find(({ id }) => id === child.chatId)?.status;
                  const isOpen =
                    status !== undefined &&
                    !["done", "settled", "stopped", "failed", "not_started"].includes(status);
                  if (!isOpen || isSilent.has(child.chatId)) continue;
                  seen.lookedAt += 1;
                  waits.push({ by: chatId, on: child.title, at: read });
                  everWaited.push({ by: chatId, on: child.title, at: read });
                }
                return;
              }
              case "reply":
                yield* replyAll;
                return;
              case "send":
                if (thread !== undefined) yield* say(thread.chatId);
                return;
              case "send inside":
                if (leaving !== undefined) yield* say(leaving.chatId);
                return;
              case "send to main":
                yield* say(main);
                return;
              case "send to the other tree":
                yield* say(outside);
                return;
              case "write":
              case "write across":
              case "write inside": {
                // From one inside, when there is one: only those have a thread above to tell.
                const writer = step === "write" ? run : (inner ?? run);
                if (writer === undefined) return;
                const [runId, from] = writer;
                const own = yield* store.listChatTree(scopeA, from);
                const readers = threads.filter(
                  ({ chatId }) =>
                    chatId !== from &&
                    (step === "write" ||
                      own.some((each) => each.chatId === chatId) === (step === "write inside")),
                );
                if (readers.length === 0) return;
                yield* write(writer, pick(readers).chatId).pipe(
                  Effect.catch(() => Effect.die(new Error(`${runId} could not write`))),
                );
                return;
              }
              case "near the limit":
                yield* comeNearTheLimit(1);
                return;
              case "past the limit":
                yield* comeNearTheLimit(0);
                return;
              case "keep going":
              case "no more":
                yield* decideTalks(step === "no more" ? "stop" : "keep_going");
                return;
              case "continue with mail":
                yield* continueHeld;
                return;
              case "more work": {
                const child = threads.find((each) => each.parentChatId === run?.[1]);
                if (run === undefined || child === undefined) return;
                yield* giveWork(run, child.chatId);
                return;
              }
              case "answer as a thread": {
                // One at work reads what it is asked once its own turn is over.
                for (const [runId, chatId] of Array.from(working)) {
                  const waiting = yield* store.listPendingThreadMessages(scopeA, chatId);
                  if (waiting.some(({ kind }) => kind === "question")) {
                    yield* app.end(runId, "completed");
                  }
                }
                yield* app.breathe;
                for (const [runId, chatId] of Array.from(working)) {
                  for (const { id, kind, fromChatId, toChatId } of yield* store.listThreadMessages(
                    scopeA,
                    chatId,
                  )) {
                    if (kind !== "question" || toChatId !== chatId || fromChatId === null) continue;
                    const answered = yield* store
                      .answerQuestionAsThread(scopeA, {
                        id: randomUUID(),
                        questionId: id,
                        fromChatId: chatId,
                        fromRunId: runId,
                        toChatId: fromChatId,
                        readerMode: null,
                        body: "That one",
                        payload: { outcome: "words" },
                      })
                      .pipe(
                        // Answered already, or its run is being stopped.
                        Effect.catchIf(
                          (error) => error instanceof StudioInvalidTransitionError,
                          () => Effect.undefined,
                        ),
                      );
                    if (answered?.kind !== "answered") continue;
                    seen.answered += 1;
                    yield* app.mailbox.saved(scopeA, [answered.answer]);
                  }
                }
                return;
              }
              case "start a thread": {
                // Often from the last one that started, or trees would seldom get deep.
                const from = pick([true, false]) ? [...working].at(-1) : run;
                if (from !== undefined && made.length < 9) yield* startThread(from[0], from[1]);
                return;
              }
              case "start on its own":
                if (run !== undefined && made.length < 9) yield* startThread(run[0]);
                return;
              case "move under": {
                const under = threads.length === 0 ? undefined : pick(threads);
                if (thread === undefined || under === undefined || isTop(thread.chatId)) return;
                yield* move(thread.chatId, under.chatId);
                return;
              }
              case "move under a stopped tree": {
                const isStopped = threads.filter(({ chatId }) => stoppedByPerson.has(chatId));
                if (isStopped.length === 0) yield* stop(main, "person");
                const under = isStopped.length === 0 ? main : pick(isStopped).chatId;
                const free = threads.filter(
                  ({ chatId, rootChatId }) =>
                    !isTop(chatId) && chatId !== under && (rootChatId ?? chatId) !== main,
                );
                if (free.length > 0) yield* move(pick(free).chatId, under);
                return;
              }
              case "subtree with a wider thread": {
                const outer = leaving?.parentChatId ?? null;
                if (leaving === undefined || outer === null) return;
                yield* store.updateChat(scopeA, { chatId: outer, lastTarget: target });
                yield* store.updateChat(scopeA, {
                  chatId: leaving.chatId,
                  lastTarget: {
                    ...target,
                    options: { ...target.options, permissionMode: "full_access" },
                  },
                });
                const beside = threads.filter(
                  ({ chatId, lastTarget }) =>
                    chatId !== outer && lastTarget?.options.permissionMode !== "full_access",
                );
                if (isTop(outer)) yield* move(leaving.chatId, null);
                else if (beside.length > 0) yield* move(outer, pick(beside).chatId);
                return;
              }
              case "under a wider one in a narrower tree": {
                // One at work with less would be the narrower one itself.
                const resting = inside.filter(
                  ({ chatId }) => !app.scheduler.isChatBusy(scopeKey, chatId),
                );
                const wide = resting.length === 0 ? undefined : pick(resting);
                const moving = threads.find(
                  ({ chatId }) =>
                    !isTop(chatId) && chatId !== wide?.chatId && chatId !== wide?.parentChatId,
                );
                const outer = wide?.parentChatId ?? null;
                if (wide === undefined || outer === null || moving === undefined) return;
                yield* store.updateChat(scopeA, { chatId: outer, lastTarget: target });
                for (const { chatId } of [wide, moving]) {
                  yield* store.updateChat(scopeA, {
                    chatId,
                    lastTarget: {
                      ...target,
                      options: { ...target.options, permissionMode: "full_access" },
                    },
                  });
                }
                yield* move(moving.chatId, wide.chatId);
                return;
              }
              case "delete the one it told": {
                for (const { chatId, parentChatId } of inside) {
                  if (parentChatId === null || isTop(parentChatId)) continue;
                  const sent = yield* store.listThreadMessages(scopeA, chatId);
                  const isTold = sent.some(
                    (message) =>
                      message.kind === "report" &&
                      message.state !== "cancelled" &&
                      message.fromChatId === chatId &&
                      message.toChatId === parentChatId,
                  );
                  if (!isTold) continue;
                  yield* move(chatId, outside);
                  yield* deleteThread(parentChatId);
                  if ((yield* store.getChat(scopeA, chatId))?.parentChatId === outside) {
                    seen.oldParentGone += 1;
                  }
                  return;
                }
                return;
              }
              case "join two stopped apart": {
                const isThere = (chatId: string): boolean =>
                  threads.some((each) => each.chatId === chatId);
                const pair = [...stoppedApart.values()].find(
                  (two) => two.every(isThere) && !two.every(isTop),
                );
                if (pair === undefined) return;
                const [one, other] = pair;
                yield* isTop(one) ? move(other, one) : move(one, other);
                if (
                  (yield* store.listChatTree(scopeA, one)).some((each) => each.chatId === other)
                ) {
                  seen.joinedStopped += 1;
                }
                return;
              }
              case "make separate":
                if (leaving !== undefined) yield* move(leaving.chatId, null);
                return;
              case "stop":
                if (thread !== undefined) yield* stopAndCheck(thread.chatId, "person");
                return;
              case "stop all":
                yield* stopAndCheck(main, "person");
                return;
              case "stop the other tree":
                yield* stopAndCheck(outside, "person");
                return;
              case "stop one run":
                if (run === undefined) return;
                stoppedByPerson.add(run[1]);
                noteStop(
                  run[1],
                  "person",
                  (yield* store.getRun(scopeA, run[0]))?.status === "cancelling",
                );
                yield* app.dispatcher.cancelRun(scopeA, { runId: run[0] });
                stopAt.set(run[1], (moment += 1));
                return;
              case "stop as it ends":
                if (run === undefined) return;
                yield* Effect.all(
                  [
                    app.end(run[0], pick(["completed", "failed"])),
                    stop(pick([main, run[1]]), "person").pipe(Effect.ignore),
                    startThread(run[0], run[1]).pipe(Effect.ignore),
                  ],
                  { concurrency: "unbounded" },
                );
                return;
              case "reach the limit as it stops": {
                const hit = inner ?? run;
                if (hit === undefined) return;
                yield* Effect.all(
                  [
                    stop(pick([main, hit[1]]), "person").pipe(Effect.ignore),
                    app.end(hit[0], "failed", true),
                  ],
                  { concurrency: "unbounded" },
                );
                return;
              }
              case "stop twice":
                for (let time = 0; time < 2; time += 1) {
                  const child = threads.find((each) => each.parentChatId === run?.[1]);
                  if (child !== undefined && pick([true, false])) {
                    yield* stop(child.chatId, "thread");
                  } else {
                    yield* stop(pick([main, thread?.chatId ?? main]), "person");
                  }
                }
                return;
              case "agent stops and goes on": {
                const child = threads.find((each) => each.parentChatId === run?.[1]);
                if (run === undefined || child === undefined) return;
                yield* stop(child.chatId, "thread");
                if (pick([true, false])) yield* app.breathe;
                yield* giveWork(run, child.chatId);
                return;
              }
              case "agent stops": {
                const child = threads.find((each) => each.parentChatId === run?.[1]);
                if (child !== undefined) yield* stopAndCheck(child.chatId, "thread");
                return;
              }
              case "settle":
                if (leaving === undefined) return;
                yield* app.dispatcher.cancelMatchingRuns(
                  ({ chatId }) => chatId === leaving.chatId,
                  "chat_archived",
                );
                yield* store.updateChat(scopeA, { chatId: leaving.chatId, status: "archived" });
                yield* app.mailbox.threadSettled(scopeA);
                return;
              case "reopen": {
                const settled = (yield* all).find(({ status }) => status === "archived");
                if (settled === undefined) return;
                yield* store.reopenChat(scopeA, settled.chatId);
                yield* app.mailbox.lookAgain(scopeA, settled.chatId);
                return;
              }
              case "delete":
                if (leaving !== undefined) yield* deleteThread(leaving.chatId);
                return;
              case "quit":
              case "crash":
                yield* restart(step === "quit");
                return;
              case "go on":
                if (thread !== undefined) yield* goOn(thread.chatId);
                return;
              case "fill the slots":
                app.scheduler.setMaxRunning(1);
                return;
              case "free the slots":
                app.scheduler.setMaxRunning(4);
                yield* app.dispatcher.pumpScheduler;
                return;
              case "reach the limit":
              case "reach the limit inside": {
                const within = [...working].filter(([, chatId]) =>
                  inside.some((each) => each.chatId === chatId),
                );
                const hit = step === "reach the limit" || within.length === 0 ? run : pick(within);
                if (hit !== undefined) yield* app.end(hit[0], "failed", true);
                return;
              }
              case "try now": {
                const [held] = app.scheduler.queuedMatching((entry) => !entry.isFromPerson);
                if (held !== undefined) yield* app.limitHolds.tryNow(scopeA, held.runId);
                return;
              }
              case "the limit ends":
                yield* TestClock.adjust(limitMillis);
            }
          });

        const check = Effect.gen(function* () {
          assert.isEmpty(problems, `A prompt was wrong.\n${problems.join("\n\n")}`);
          for (const [id, sent] of sentAt) {
            const message = yield* store.getThreadMessage(scopeA, id);
            if (message?.state !== "cancelled" || message.stateReason != null) continue;
            const stopped = stopAt.get(message.toChatId ?? "") ?? 0;
            assert.isAbove(stopped, sent, "An earlier Stop took a message");
          }
          const reported = new Set<string>();
          for (const { chatId, parentChatId } of yield* all) {
            for (const message of yield* store.listThreadMessages(scopeA, chatId)) {
              const { kind, state: now, fromChatId, toChatId } = message;
              // Not a Stop, but a record of what it told a thread that is gone.
              const isRecord = message.stateReason === "thread_deleted";
              if (kind === "report" && now === "cancelled" && !isRecord && fromChatId === chatId) {
                const isAlong = parentChatId === null || toChatId === parentChatId;
                assert.isTrue(isAlong, `${chatId} left word of its Stop behind`);
              }
              if (message.kind !== "report" || message.toChatId !== chatId) continue;
              if (now !== "cancelled" && !isRecord) {
                const isFor = reportFor.get(message.id) ?? chatId;
                assert.strictEqual(chatId, isFor, `${fromChatId} told another thread`);
                reportFor.set(message.id, chatId);
              }
              // What only says that another thread was told is no report to this one.
              if (message.fromRunId === null || isRecord) continue;
              // Again only to one that was told to wait since, or gave it more: once for each time.
              const { id, fromLabel, fromRunId, createdAt } = message;
              const theirs = yield* store.listThreadMessages(scopeA, message.fromChatId ?? "");
              const place = theirs.findIndex((each) => each.id === id);
              const earlier = theirs
                .slice(0, place)
                .findLast((each) => each.kind === "report" && each.fromRunId === fromRunId);
              if (earlier !== undefined) {
                seen.toldAgain += 1;
                // One held back has the time of the last Stop, which may be after what it was given.
                const begun = yield* store.getRun(scopeA, fromRunId);
                const from =
                  earlier.state === "cancelled" && begun !== undefined
                    ? begun.createdAt
                    : earlier.createdAt;
                const since = (when: string) => when >= from && when <= createdAt;
                const isAwaited =
                  everWaited.some(
                    ({ by, on, at: when }) => by === chatId && on === fromLabel && since(when),
                  ) ||
                  theirs.some(
                    (each) =>
                      each.kind === "message" &&
                      each.fromChatId === chatId &&
                      since(each.createdAt),
                  );
                assert.isTrue(isAwaited, `${fromRunId} reported twice`);
              }
              const work = earlier === undefined ? fromRunId : `${fromRunId} ${id}`;
              assert.isFalse(reported.has(work), `${work} reported twice`);
              reported.add(work);
              if (message.state === "cancelled") {
                assert.property(message.payload, "heldBackFor", "Stop threw a report away");
              }
              (message.state === "cancelled" ? seen.heldBack : seen.reports).add(message.id);
            }
          }
          for (const { chatId } of yield* all) {
            const own: ReadonlyArray<StudioRun> = yield* store.listRuns(scopeA, chatId);
            for (const message of yield* store.listThreadMessages(scopeA, chatId)) {
              if (message.kind !== "report" || message.fromChatId !== chatId) continue;
              if (readStudioReport(message).outcome !== "failed") continue;
              const last = own.findIndex(({ runId }) => runId === message.fromRunId);
              const paused = pausedRunOf(own.slice(0, last + 1));
              assert.isNull(paused, `${chatId} goes on, and was reported as failed`);
            }
          }
          // The window, the store and a quit say of the same runs that they wait for a limit.
          const runWaits = app.scheduler.runWaits(scopeKey);
          const rows = (yield* store.listHeldRuns(scopeA)).map(({ run }) => run.runId);
          const staying = app.scheduler.queuedMatching(app.limitHolds.staysQueued);
          assert.sameMembers(
            staying.map(({ runId }) => runId),
            rows,
            "A quit ends others than are saved as waiting",
          );
          for (const [runId, on] of Object.entries(runWaits)) {
            assert.strictEqual(rows.includes(runId), typeof on === "object", `${runId} waits`);
            if (typeof on === "object") everHeld.add(runId);
            else if (everHeld.has(runId)) seen.limitOverInQueue += 1;
          }
          for (const { chatId, status, parentChatId } of yield* all) {
            if (parentChatId === null) {
              const owed = yield* store.saveDueReports(scopeA, chatId);
              assert.deepStrictEqual(owed, [], "Owed a report");
            }
            const runs: ReadonlyArray<StudioRun> = yield* store.listRuns(scopeA, chatId);
            const isBusy = app.scheduler.isChatBusy(scopeKey, chatId);
            assert.strictEqual(
              isBusy,
              runs.some((run) => !isTerminalRunStatus(run.status)),
              "A run was left behind",
            );
            const { status: situation } =
              (yield* store.describeThreads(scopeA, [chatId])).get(chatId) ?? {};
            const wait = runWaits[runs.at(-1)?.runId ?? ""];
            if (typeof wait === "object") {
              seen.limited += 1;
              if (parentChatId !== null) seen.limitedInside += 1;
              assert.strictEqual(situation, "waiting_for_usage_limit", `${chatId} is held`);
            }
            if (situation === "waiting_for_usage_limit") {
              const isKept = yield* store.isHeldByStop(scopeA, chatId);
              assert.isFalse(isKept, `${chatId} says it goes on, though the person stopped it`);
            }
            if (pausedRunOf(runs) !== null && !isBusy && status === "active") {
              const ends = runs.map((run) => `${run.origin} ${run.status}/${run.errorCode ?? ""}`);
              const isKept = yield* store.isHeldByStop(scopeA, chatId);
              assert.isTrue(isKept, `${chatId} was forgotten: ${ends.join(", ")}`);
            }
            seen.wentOn += runs.filter(
              (run) => run.clientRequestId.startsWith(goOnRequestPrefix) && hadAgent(run),
            ).length;
            const pending = yield* store.listPendingThreadMessages(scopeA, chatId);
            const isPersons = tellingRunOf(runs)?.status === "interrupted" || status === "archived";
            const isHeld = app.mailbox.heldMail(scopeA)[chatId] !== undefined;
            // What keeps the others is how much their tree did, which their status doesn't say.
            if (
              isHeld &&
              stoppedByPerson.has(chatId) &&
              (yield* store.isHeldByStop(scopeA, chatId))
            ) {
              const now = (yield* store.describeThreads(scopeA, [chatId])).get(chatId)?.status;
              // One that was cut off before says that, which waits for them as well.
              assert.include(["waiting_for_person", "interrupted"], now, `${chatId} waits`);
              seen.waitsForPerson += 1;
            }
            const isWoken = pending.length === 0 || isBusy || isPersons || isHeld;
            assert.isTrue(isWoken, `${chatId} was not woken`);
          }
          let paused = 0;
          for (const [id, mode] of writtenWith) {
            const message = yield* store.getThreadMessage(scopeA, id);
            // One whose sender is gone stays there, and starts nothing.
            const isClosed =
              message?.fromChatId !== null && closedByPerson.has(message?.toChatId ?? "");
            assert.isFalse(message?.state === "pending" && isClosed, "It waits in a stopped tree");
            if (message?.state === "pending" && message.stateReason === "paused") paused += 1;
            if (message?.state !== "delivered" || message.deliveredRunId === null) continue;
            seen.written += 1;
            const reader = yield* store.getRun(scopeA, message.deliveredRunId);
            const read = reader?.target.options.permissionMode ?? "supervised";
            assert.strictEqual(capPermissionMode(read, mode), read, "It reached too far");
          }
          if (paused > 0) {
            const isAsked = (yield* store.listPausedTalks(scopeA)).length > 0;
            assert.isTrue(isAsked, "Paused, and nobody asks the person");
          }
          const snapshot = yield* app.projection.buildSnapshot({
            scope: scopeA,
            capabilities: [],
            runnerPhase: "ready",
            notice: null,
            runWaits: () => ({}),
          });
          const mains = (yield* active).filter(({ parentChatId }) => parentChatId === null);
          const ids = mains.map(({ chatId }) => chatId);
          const counts = yield* store.countThreadsInside(scopeA, ids);
          const shown = growStudioThreadForest(snapshot.chats).byId;
          for (const chatId of ids) {
            const counted = { ...counts.get(chatId) };
            assert.deepStrictEqual(
              { ...shown.get(chatId)?.inside },
              counted,
              "The window counts otherwise",
            );
          }
          for (const chat of yield* all) {
            const above = yield* store.listChatAncestors(scopeA, chat.chatId);
            seen.deepest = Math.max(seen.deepest, above.length);
          }
        });

        const told = <E, R>(work: Effect.Effect<void, E, R>) =>
          work.pipe(
            Effect.catchCause((cause) =>
              Effect.die(new Error(`Sequence ${sequence}: ${log.join(", ")}\n${String(cause)}`)),
            ),
          );
        const isMeeting = pick([true, false]);
        const opening = pick(isMeeting ? encounters : beginnings);
        for (let index = 0; index < stepsEach; index += 1) {
          const step = opening[index] ?? pick(possible);
          log.push(step);
          // A meeting needs everybody there, and only then may it go fast.
          const isPreparing = isMeeting && index < opening.length - 1;
          const isHurried = pick([true, false, false]) && !isPreparing;
          if (isHurried) {
            seen.hurried += 1;
            log.push("at once");
          }
          yield* told(
            passingTime(act(step)).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  isHurried ? app.breathe : app.rest.pipe(Effect.andThen(check)),
                ),
              ),
            ),
          );
        }

        // Everybody does what is asked of them now, so all of it must come to an end.
        log.push("the end");
        yield* told(
          Effect.gen(function* () {
            app.scheduler.setMaxRunning(4);
            yield* app.dispatcher.pumpScheduler;
            for (let round = 0; ; round += 1) {
              assert.isBelow(round, 40, "It never ends");
              if (hasLimits) yield* TestClock.adjust(limitMillis);
              yield* app.rest;
              for (const { chatId } of yield* active) yield* goOn(chatId);
              yield* replyAll;
              yield* decideTalks("keep_going");
              yield* continueHeld;
              for (const runId of Array.from(working.keys())) yield* app.end(runId, "completed");
              yield* app.rest;
              if (working.size + app.scheduler.countEndedByQuit(() => false) > 0) continue;
              if ((yield* store.listChatsWithPendingThreadMessages(scopeA)).length > 0) continue;
              if ((yield* store.listOpenQuestionsForPerson(scopeA)).length > 0) continue;
              if ((yield* store.listPausedTalks(scopeA)).length > 0) continue;
              const open = yield* Effect.forEach(made, openInside);
              if (open.some((count) => count > 0)) continue;
              // A main thread is inside none, and may itself wait to hear whether to go on.
              const paused = yield* store.listPausedTalks(scopeA);
              if (paused.length === 0) break;
            }
            yield* check;
            const live = new Set((yield* all).map(({ chatId }) => chatId));
            for (const { by, on, at: since } of waits) {
              if (!live.has(by) || !live.has(on)) continue;
              const reports = (yield* store.listThreadMessages(scopeA, by)).filter(
                ({ kind, fromLabel, createdAt }) =>
                  kind === "report" && fromLabel === on && createdAt >= since,
              );
              assert.isNotEmpty(reports, `${by} waited for ${on} in vain`);
            }
            for (const [, { status }] of yield* store.describeThreads(scopeA, made)) {
              assert.notInclude(
                [
                  "working",
                  "waiting_for_person",
                  "waiting_for_parent",
                  "waiting_for_threads",
                  "waiting_for_usage_limit",
                ],
                status,
              );
              assert.isFalse(isStudioThreadStateOpen(status === "interrupted" ? status : "none"));
            }
          }),
        );
        for (const { chatId } of yield* all) {
          yield* store.updateChat(scopeA, { chatId, status: "archived" });
        }
      }
    }).pipe(Effect.provide(harness.layer));
  },
  60_000,
);

// Only of the fixed seeds is it known what comes up.
it.skipIf(process.env.ZEKE_THREAD_SEEDS !== undefined)("came to what it is about", () => {
  assert.isAbove(seen.reports.size, 8);
  assert.isAbove(seen.heldBack.size, 8);
  assert.isAbove(seen.stops, 8);
  assert.isAtLeast(seen.deepest, 3);
  assert.isAbove(seen.written, 8);
  assert.isAbove(seen.refused, 3);
  assert.isAbove(seen.toldAgain, 1);
  assert.isAbove(seen.lookedAt, 8);
  assert.isAbove(seen.asked, 1);
  assert.isAbove(seen.hurried, 100);
  assert.isAbove(seen.waitedFor, 8);
  assert.isAbove(seen.stoppedAlong, 8);
  assert.isAbove(seen.toldOfStop.person, 1);
  assert.isAbove(seen.toldOfStop.thread, 1);
  assert.isAbove(seen.withoutOwnSetup, 8);
  assert.isAbove(seen.answered, 1);
  assert.isAbove(seen.waitsForPerson, 1);
  assert.isAbove(seen.typedAndStopped.completed, 3);
  assert.isAbove(seen.typedAndStopped["never had"], 3);
  assert.isAbove(seen.pausedAndStopped, 3);
  assert.isAbove(seen.startedUnderStop, 3);
  assert.isAbove(seen.started, 5);
  assert.isAbove(seen.movedUnder, 5);
  assert.isAbove(seen.movedOut, 5);
  assert.isAbove(seen.movedUnderStop, 5);
  assert.isAbove(seen.tooWide, 3);
  assert.isAbove(seen.tooWideAbove, 1);
  assert.isAbove(seen.oldParentGone, 1);
  assert.isAbove(seen.joinedStopped, 1);
  assert.isAbove(seen.keptApart, 1);
  assert.isAbove(seen.limited, 20);
  assert.isAbove(seen.limitedInside, 10);
  assert.isAbove(seen.limitedMoved, 1);
  assert.isAbove(seen.limitedStopped, 3);
  assert.isAbove(seen.limitedUnderStop, 1);
  assert.isAbove(seen.limitedAsStopped, 1);
  assert.isAbove(seen.limitedAndNeverHad, 1);
  assert.isAbove(seen.limitOverInQueue, 1);
  assert.isAbove(seen.wentOn, 20);
});
