import { assert, it } from "@effect/vitest";
import {
  capPermissionMode,
  isTerminalRunStatus,
  type StudioPermissionMode,
  type StudioRun,
} from "@zeke/shared";
import { isStudioThreadStateOpen } from "@zeke/shared/studioThreadProgress";
import { studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { afterEach } from "vitest";
import {
  commitRunPayload,
  finalizeTracksAsInterrupted,
  type RunScopedRunnerPayload,
} from "../src/main/studio/runnerEventCommitter.ts";
import {
  StudioInvalidInputError,
  StudioStore,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioDispatcher } from "../src/main/studio/studioDispatch.ts";
import { makeStudioMailbox } from "../src/main/studio/studioMailbox.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { StudioRunScheduler } from "../src/main/studio/studioScheduler.ts";
import { makeStudioSendMessage } from "../src/main/studio/studioSendMessage.ts";
import { makeStopThreads } from "../src/main/studio/studioStopThreads.ts";
import { growStudioThreadForest } from "../src/renderer/lib/studioThreadTree.ts";
import { cleanupTempDirs, makeBaseTarget } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { runStudioSqlForTests } from "./studioStoreTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Random orders of what can happen to threads inside threads, with the real
 * store, scheduler, dispatcher, mailbox and Stop, and a runner that does as it is
 * told. After every step: no run is reported twice, nobody owes a report or lost
 * one, Stop left nothing open inside, no message reached a thread that may do more than
 * its sender, and the window counts what the store does. In the end
 * everybody does what is asked of them, and then nothing may wait any more.
 */

/** Several, for one alone may never come to a rare order. */
const seeds = [20_261_226, 1, 77, 4_242, 999_331];
const sequences = 12;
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
  "fail",
  "ask",
  "reply",
  "send",
  "send inside",
  "write",
  "write",
  "write",
  "write outside",
  "near the limit",
  "keep going",
  "no more",
  "continue with mail",
  "more work",
  "start a thread",
  "start a thread",
  "stop",
  "stop all",
  "stop as it ends",
  "agent stops",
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
] as const;
type Step = (typeof steps)[number];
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
  ["send", "write outside", "start a thread", "near the limit", "write outside", "keep going"],
  // What one reported waits unread as its parent is stopped.
  ["send", "start a thread", "start a thread", "finish", "finish", "stop all", "send to main"],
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

const makeApp = (store: StudioStoreService, working: Working) =>
  Effect.gen(function* () {
    const directories = yield* StudioDirectories;
    const serviceScope = yield* Scope.make();
    const scheduler = new StudioRunScheduler();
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
      directories,
      scheduler,
      projection,
      serviceScope,
      knownOpenScopes: new Map([[scopeKey, scopeA]]),
      gitBinary: null,
      isChatDeleting: () => false,
      onStoreError: () => {},
      supervisor: {
        start: Effect.void,
        state,
        waitUntilReady: () => Effect.succeed(true),
        dispatchRun: (_scope, { runId, chatId }) =>
          Effect.gen(function* () {
            working.set(runId, chatId);
            yield* commit({ _tag: "RunStarted", runId, startedAt: at() });
            return true;
          }),
        cancelRun: (runId) => Effect.sync(() => stopping.push(runId)).pipe(Effect.asVoid),
        forgetRun: (runId) => Effect.sync(() => working.delete(runId)).pipe(Effect.asVoid),
        decideApproval: () => Effect.die("No approvals here"),
        retireSessions: () => Effect.void,
      },
      mailbox: {
        takeFor: (entry) => mailbox.takeFor(entry),
        handedOver: (runId) => mailbox.handedOver(runId),
        runEnded: (scope, ended) => mailbox.runEnded(scope, ended),
        threadStopped: (scope, chatId, runId) => mailbox.threadStopped(scope, chatId, runId),
        personSpoke: (scope, chatId) => mailbox.personSpoke(scope, chatId),
        personWentOn: (scope, chatId) => mailbox.personWentOn(scope, chatId),
        wakeWaiting: Effect.suspend(() => mailbox.wakeWaiting),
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
      isChatDeleting: () => false,
      isGitBusy: () => Effect.succeed(false),
    });
    const { stop } = makeStopThreads({ store, dispatcher, mailbox, projection });

    const commit = (payload: RunScopedRunnerPayload) =>
      commitRunPayload(
        store,
        { scope: scopeA, runId: payload.runId, chatId: working.get(payload.runId)! },
        payload,
      );
    /** As `studioSupervisorEvents.ts` does when a run ends. */
    const end = (runId: string, status: "completed" | "failed" | "cancelled") =>
      Effect.gen(function* () {
        if (!working.has(runId)) return;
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
        });
        working.delete(runId);
        if (detail?.kind === "run_finished") yield* mailbox.runEnded(scopeA, detail);
        dispatcher.clearPendingFallbackReceipt(runId);
        scheduler.releaseActive(runId);
        yield* dispatcher.pumpScheduler;
      });

    /** Lets everything that goes on by itself come to rest. */
    const rest = Effect.gen(function* () {
      for (let calm = 0; calm < 2;) {
        const before = `${working.size}:${scheduler.activeAndQueuedCount()}`;
        yield* TestClock.adjust("20 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        const next = stopping.shift();
        if (next !== undefined) yield* end(next, "cancelled");
        const isCalm =
          next === undefined &&
          scheduler.activeMatching(({ runId }) => scheduler.isStarting(runId)).length === 0 &&
          before === `${working.size}:${scheduler.activeAndQueuedCount()}`;
        calm = isCalm ? calm + 1 : 0;
      }
    });
    return { dispatcher, mailbox, projection, scheduler, stop, end, rest, serviceScope };
  });

/** What came up over all seeds. */
const seen = {
  reports: new Set(),
  heldBack: new Set(),
  stops: 0,
  deepest: 0,
  written: 0,
  refused: 0,
  asked: 0,
};

it.effect.each(seeds)(
  "reports each piece of work once and leaves nobody waiting, whatever order things happen in: %i",
  (seed) => {
    const pick = makePick(seed);
    const harness = makeStudioHarness({ enabled: false });
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      const working: Working = new Map();
      let app = yield* makeApp(store, working);

      const restart = (isOrderly: boolean) =>
        Effect.gen(function* () {
          if (isOrderly) {
            const queued = app.scheduler.releaseAllQueued();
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
          app = yield* makeApp(store, working);
          yield* app.mailbox.scopeOpened(scopeA);
        });

      for (let sequence = 0; sequence < sequences; sequence += 1) {
        const target = makeBaseTarget();
        const { chatId: main } = yield* store.createChat(scopeA, {
          title: "Main",
          lastTarget: target,
        });
        /** A thread outside the tree, to write to and from. */
        const { chatId: outside } = yield* store.createChat(scopeA, {
          title: "Outside",
          lastTarget: target,
        });
        const made: Array<string> = [main, outside];
        /** What the run that wrote a message could do. */
        const writtenWith = new Map<string, StudioPermissionMode>();
        const log: Array<string> = [];
        const tree = store.listChatTree(scopeA, main);
        const all = Effect.forEach(made, (chatId) => store.getChat(scopeA, chatId)).pipe(
          Effect.map((chats) => chats.filter((chat) => chat !== undefined)),
        );
        const active = all.pipe(
          Effect.map((chats) => chats.filter(({ status }) => status === "active")),
        );
        const pickRun = () => (working.size === 0 ? undefined : pick([...working]));

        const startChild = (parentChatId: string, runId: string) =>
          Effect.gen(function* () {
            const id = `t${sequence}-${made.length}`;
            const { brief } = yield* store.createChildChat(scopeA, {
              chatId: id,
              parentChatId,
              spawnedByRunId: runId,
              title: id,
              lastTarget: target,
              brief: { body: "Work" },
            });
            made.push(id);
            yield* app.mailbox.saved(scopeA, [brief]);
          }).pipe(
            // Its run was being stopped.
            Effect.catchIf(
              (error) => error instanceof StudioInvalidInputError,
              () => Effect.void,
            ),
          );

        const say = (chatId: string) => {
          const permissionMode = pick(modes);
          return app.dispatcher.startRun(scopeA, {
            chatId,
            clientRequestId: randomUUID(),
            prompt: words,
            target: { ...target, options: { ...target.options, permissionMode } },
          });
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
            if (!answer.ok) seen.refused += 1;
            else if (mode !== undefined) writtenWith.set(id, mode);
          });
        /** As if the threads had gone on for long without the person. */
        const comeNearTheLimit = Effect.sync(() => {
          const here = `IN (${made.map((id) => `'${id}'`).join(", ")})`;
          for (const sql of [
            `UPDATE thread_wakes SET runs = ${studioTalkLimits.runsInTree - 2}
              WHERE runs > 0 AND chat_id ${here}`,
            `UPDATE thread_wakes SET outside_runs = ${studioTalkLimits.runsInGroup - 1}
              WHERE outside_runs > 0 AND chat_id ${here}`,
            `UPDATE thread_talks SET low_runs = ${studioTalkLimits.rounds - 1},
                                     high_runs = ${studioTalkLimits.rounds - 1}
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
              yield* app.mailbox.decideTalk(scopeA, { kind, chatIds, decision });
            }
          });
        const continueHeld = Effect.gen(function* () {
          for (const chatId of Object.keys(app.mailbox.heldMail(scopeA))) {
            yield* app.mailbox.personContinued(scopeA, chatId);
          }
        });

        const goOn = (chatId: string) =>
          Effect.gen(function* () {
            const run = (yield* store.listRuns(scopeA, chatId)).at(-1);
            if (run?.status !== "interrupted") return;
            yield* app.dispatcher.recoverRun(scopeA, {
              chatId,
              runId: run.runId,
              clientRequestId: randomUUID(),
              mode: "continue",
            });
          });
        const replyAll = Effect.gen(function* () {
          for (const question of yield* store.listOpenQuestionsForPerson(scopeA)) {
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
        const stopAndCheck = (chatId: string, by: "person" | "thread") =>
          Effect.gen(function* () {
            seen.stops += (yield* app.stop(scopeA, chatId, by)).stoppedInside;
            yield* app.rest;
            assert.strictEqual(yield* openInside(chatId), 0, "Something inside went on");
            const woken = app.scheduler.activeMatching((each) => each.chatId === chatId);
            for (const { runId } of woken) {
              const run = yield* store.getRun(scopeA, runId);
              assert.strictEqual(run?.origin, "studio", "It started again by itself");
            }
          });

        const act = (step: Step) =>
          Effect.gen(function* () {
            const run = pickRun();
            const threads = yield* active;
            const thread = threads.length === 0 ? undefined : pick(threads);
            const inside = threads.filter(({ parentChatId }) => parentChatId !== null);
            const leaving = inside.length === 0 ? undefined : pick(inside);
            switch (step) {
              case "finish":
                if (run !== undefined) yield* app.end(run[0], "completed");
                return;
              case "fail":
                if (run !== undefined) yield* app.end(run[0], "failed");
                return;
              case "ask":
                if (run === undefined) return;
                yield* store
                  .askQuestion(scopeA, {
                    id: randomUUID(),
                    fromRunId: run[0],
                    onlyPerson: pick([true, false]),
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
              case "write":
              case "write outside": {
                const other = step === "write" ? thread?.chatId : outside;
                if (run === undefined || other === undefined) return;
                const [runId, from] = run;
                yield* write(run, other === from ? main : other).pipe(
                  Effect.catch(() => Effect.die(new Error(`${runId} could not write`))),
                );
                return;
              }
              case "near the limit":
                yield* comeNearTheLimit;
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
                yield* app.mailbox.send(scopeA, {
                  fromChatId: run[1],
                  fromRunId: run[0],
                  toChatId: child.chatId,
                  kind: "message",
                  body: "This too",
                });
                return;
              }
              case "start a thread":
                if (run !== undefined && made.length < 9) yield* startChild(run[1], run[0]);
                return;
              case "stop":
                if (thread !== undefined) yield* stopAndCheck(thread.chatId, "person");
                return;
              case "stop all":
                yield* stopAndCheck(main, "person");
                return;
              case "stop as it ends":
                if (run === undefined) return;
                yield* Effect.all(
                  [
                    app.end(run[0], pick(["completed", "failed"])),
                    app.stop(scopeA, pick([main, run[1]]), "person").pipe(Effect.ignore),
                    startChild(run[1], run[0]).pipe(Effect.ignore),
                  ],
                  { concurrency: "unbounded" },
                );
                return;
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
                yield* app.mailbox.lookForAll(scopeA);
                return;
              case "reopen": {
                const settled = (yield* all).find(({ status }) => status === "archived");
                if (settled === undefined) return;
                yield* store.reopenChat(scopeA, settled.chatId);
                yield* app.mailbox.lookAgain(scopeA, settled.chatId);
                return;
              }
              case "delete":
                if (leaving === undefined) return;
                yield* app.dispatcher.cancelMatchingRuns(
                  ({ chatId }) => chatId === leaving.chatId,
                  "chat_deleted",
                  false,
                );
                yield* app.mailbox.dropUnstarted(scopeA, leaving.chatId);
                const { sentToIt } = yield* store.deleteChat(scopeA, leaving.chatId);
                yield* app.mailbox.threadDeleted(scopeA, sentToIt);
                yield* app.mailbox.lookForAll(scopeA);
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
            }
          });

        const check = Effect.gen(function* () {
          const reported = new Set<string>();
          for (const { chatId } of yield* all) {
            for (const message of yield* store.listThreadMessages(scopeA, chatId)) {
              if (message.kind !== "report" || message.toChatId !== chatId) continue;
              if (message.fromRunId === null) continue;
              assert.isFalse(
                reported.has(message.fromRunId),
                `${message.fromRunId} reported twice`,
              );
              reported.add(message.fromRunId);
              if (message.state === "cancelled") {
                assert.property(message.payload, "heldBackFor", "Stop threw a report away");
              }
              (message.state === "cancelled" ? seen.heldBack : seen.reports).add(message.id);
            }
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
            const pending = yield* store.listPendingThreadMessages(scopeA, chatId);
            const isPersons = runs.at(-1)?.status === "interrupted" || status === "archived";
            const isHeld = app.mailbox.heldMail(scopeA)[chatId] !== undefined;
            const isWoken = pending.length === 0 || isBusy || isPersons || isHeld;
            assert.isTrue(isWoken, `${chatId} was not woken`);
          }
          let paused = 0;
          for (const [id, mode] of writtenWith) {
            const message = yield* store.getThreadMessage(scopeA, id);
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
          const shown = growStudioThreadForest(snapshot.chats).byId.get(main)?.inside;
          const counted = (yield* store.countThreadsInside(scopeA, [main])).get(main);
          assert.deepStrictEqual({ ...shown }, { ...counted }, "The window counts otherwise");
          for (const chat of yield* tree) {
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
        const opening = pick(openings);
        for (let index = 0; index < stepsEach; index += 1) {
          const step = opening[index] ?? pick(steps);
          log.push(step);
          yield* told(
            act(step).pipe(Effect.andThen(Effect.suspend(() => app.rest)), Effect.andThen(check)),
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
              yield* app.rest;
              for (const { chatId } of yield* active) yield* goOn(chatId);
              yield* replyAll;
              yield* decideTalks("keep_going");
              yield* continueHeld;
              for (const runId of Array.from(working.keys())) yield* app.end(runId, "completed");
              yield* app.rest;
              if (working.size + app.scheduler.activeAndQueuedCount() > 0) continue;
              if ((yield* store.listChatsWithPendingThreadMessages(scopeA)).length > 0) continue;
              if ((yield* store.listOpenQuestionsForPerson(scopeA)).length > 0) continue;
              if ((yield* openInside(main)) === 0) break;
            }
            yield* check;
            for (const [, { status }] of yield* store.describeThreads(scopeA, made)) {
              assert.notInclude(
                ["working", "waiting_for_person", "waiting_for_parent", "waiting_for_threads"],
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

it("came to what it is about", () => {
  assert.isAbove(seen.reports.size, 30);
  assert.isAbove(seen.heldBack.size, 40);
  assert.isAbove(seen.stops, 40);
  assert.isAtLeast(seen.deepest, 3);
  assert.isAbove(seen.written, 50);
  assert.isAbove(seen.refused, 15);
  assert.isAbove(seen.asked, 5);
});
