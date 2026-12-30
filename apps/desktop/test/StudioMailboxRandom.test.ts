import { assert, it } from "@effect/vitest";
import {
  capPermissionMode,
  isTerminalRunStatus,
  type RunTarget,
  type StudioPermissionMode,
  type StudioRun,
} from "@zeke/shared";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { randomUUID } from "node:crypto";
import { afterEach } from "vitest";
import {
  type CommittedRunEventDetail,
  commitRunPayload,
  finalizeTracksAsInterrupted,
  type RunScopedRunnerPayload,
} from "../src/main/studio/runnerEventCommitter.ts";
import type { StartRunPayload } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioDispatcher } from "../src/main/studio/studioDispatch.ts";
import { makeStudioMailbox } from "../src/main/studio/studioMailbox.ts";
import { makeStudioSendMessage } from "../src/main/studio/studioSendMessage.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { StudioRunScheduler } from "../src/main/studio/studioScheduler.ts";
import { tellingRunOf } from "../src/main/studio/studioWakeRules.ts";
import { cleanupTempDirs, makeBaseTarget } from "./studioRunnerTestHelpers.ts";
import { noStudioWorkspace } from "./studioStoreTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Random orders of what can happen to a thread, with the real store,
 * scheduler, dispatcher and mailbox, and a runner that does as it is told.
 * After every step: each message is delivered once, or shown as waiting or as
 * not delivered; no wake has more access than the thread's last agent; nothing
 * goes on by itself after an interruption; what was taken back is gone; and
 * no question waits on a thread that is not at work on it. What an agent wrote
 * from another thread is never given to a run that may do more than its own.
 */

const seed = 20_261_225;
const rawSequences = process.env["ZEKE_MAILBOX_SEQUENCES"];
const parsedSequences = Number(rawSequences);
const sequences =
  rawSequences !== undefined &&
  rawSequences !== "" &&
  Number.isInteger(parsedSequences) &&
  parsedSequences >= 1
    ? parsedSequences
    : 100;
const stepsEach = 12;

/** Mulberry32: small, and the same everywhere. */
const makeRandom = (start: number) => {
  let state = start;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return { pick: <A>(items: ReadonlyArray<A>): A => items[Math.floor(next() * items.length)]! };
};

const steps = [
  "mail",
  "mail",
  "mail",
  "be written to",
  "be written to",
  "be written to",
  "answer",
  "be asked",
  "ask",
  "reply",
  "reply",
  "send",
  "send",
  "take back",
  "take back",
  "stop",
  "finish",
  "finish",
  "finish",
  "fail after hand-over",
  "refuse in main",
  "refuse in runner",
  "refuse once",
  "accept",
  "accept",
  "accept",
  "fill the slots",
  "free the slots",
  "free the slots",
  "free the slots",
  "quit",
  "crash",
  "retry",
  "continue",
  "continue with mail",
] as const;
type Step = (typeof steps)[number];
/** Where a sequence begins, so that rare situations come up often: the rest is chance. */
const openings: ReadonlyArray<ReadonlyArray<Step>> = [
  [],
  // Nobody ever worked here, and what was sent since had more access.
  ["refuse in runner", "send", "fill the slots", "accept", "mail"],
  // An agent may have missed a message, and the next run waits for its turn.
  ["mail", "fail after hand-over", "fill the slots", "send"],
  // It asked something, was cut off, and only then got its answer.
  ["mail", "ask", "crash", "reply"],
  // It was asked something while it could not start, and then not at all.
  ["fill the slots", "be asked", "quit", "free the slots"],
  // Work was cut off.
  ["mail", "crash", "retry"],
  // What waits was written by a thread that may do less than what comes to read it.
  ["send", "be written to", "be written to", "send", "finish", "finish"],
  // The person began to go on from that, and thought better of it.
  ["mail", "crash", "mail", "fill the slots", "send", "take back"],
  // They did go on, and the app quit before it began.
  ["mail", "crash", "mail", "fill the slots", "send", "take back", "continue with mail", "quit"],
  // They did, and the first try failed.
  ["send", "quit", "mail", "refuse once", "retry"],
  [
    "send",
    "quit",
    "mail",
    "fill the slots",
    "send",
    "take back",
    "refuse once",
    "continue with mail",
    "free the slots",
  ],
];

const scopeKey = scopeKeyOf(scopeA);
const modes: ReadonlyArray<StudioPermissionMode> = ["supervised", "allow_edits", "full_access"];
const targetWith = (permissionMode: StudioPermissionMode, model = "fake-model-v1"): RunTarget => {
  const target = makeBaseTarget(undefined, "claude-code", model);
  return { ...target, options: { ...target.options, permissionMode } };
};
const markOf = (id: string): string => `<${id}>`.replaceAll(/[<>]/gu, "|");

interface World {
  refuse: "no" | "main" | "runner" | "once";
  readonly working: Map<string, string>;
  /** Prompts agents were given, in order. */
  readonly given: Array<StartRunPayload>;
  /** Ends the runner has yet to report. */
  readonly reports: Array<Extract<RunScopedRunnerPayload, { readonly _tag: "RunTerminal" }>>;
}

const terminal = (
  runId: string,
  status: "completed" | "failed" | "cancelled",
  neverReachedAgent = false,
): World["reports"][number] => ({
  _tag: "RunTerminal",
  runId,
  status,
  errorCode: status === "failed" ? "agent_failed" : null,
  errorMessage: null,
  finishedAt: new Date().toISOString(),
  ...(neverReachedAgent ? { neverReachedAgent: true } : {}),
});

const state = () => ({
  phase: "ready" as const,
  epoch: 1,
  suspended: false,
  activeRunCount: 0,
  trackedPgidCount: 0,
});

const makeApp = (store: StudioStoreService, world: World) =>
  Effect.gen(function* () {
    const directories = yield* StudioDirectories;
    const serviceScope = yield* Scope.make();
    const scheduler = new StudioRunScheduler();
    scheduler.setMaxRunning(1);
    const knownOpenScopes = new Map([[scopeKey, scopeA]]);
    const projection = makeStudioProjection({
      store,
      listener: { changed: () => Effect.void, invalidated: () => Effect.void },
      getCurrentScope: () => scopeA,
      getVisibleChatId: () => null,
      isScopeOpen: () => true,
    });
    const dispatcher = makeStudioDispatcher({
      store,
      workspace: noStudioWorkspace,
      directories,
      scheduler,
      projection,
      serviceScope,
      knownOpenScopes,
      gitBinary: null,
      isChatDeleting: () => false,
      onStoreError: (_scope, error) => {
        throw new Error(`Store failed: ${error["_tag"]}`);
      },
      supervisor: {
        start: Effect.void,
        state,
        waitUntilReady: () => Effect.succeed(true),
        dispatchRun: (_scope, payload) =>
          Effect.gen(function* () {
            const { refuse } = world;
            if (refuse === "once") world.refuse = "no";
            if (refuse === "main") return false;
            world.working.set(payload.runId, payload.chatId);
            yield* commit({
              _tag: "RunStarted",
              runId: payload.runId,
              startedAt: new Date().toISOString(),
            });
            if (refuse === "runner" || refuse === "once") {
              world.reports.push(terminal(payload.runId, "failed", true));
            } else {
              world.given.push(payload);
            }
            return true;
          }),
        cancelRun: (runId) =>
          store.transitionRun(scopeA, { runId, to: "cancelling" }).pipe(
            Effect.orDie,
            Effect.andThen(
              Effect.sync(() => {
                world.reports.push(terminal(runId, "cancelled"));
              }),
            ),
          ),
        forgetRun: () => Effect.void,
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
      isChatDeleting: () => false,
      isGitBusy: () => Effect.succeed(false),
    });

    const commit = (
      payload: RunScopedRunnerPayload,
    ): Effect.Effect<CommittedRunEventDetail | undefined> =>
      commitRunPayload(
        store,
        { scope: scopeA, runId: payload.runId, chatId: world.working.get(payload.runId)! },
        payload,
      ).pipe(Effect.map(({ detail }) => detail));

    /** As `studioSupervisorEvents.ts` does when a run ends. */
    const report = (payload: World["reports"][number]) =>
      Effect.gen(function* () {
        const { runId } = payload;
        const detail = yield* commit(payload);
        world.working.delete(runId);
        if (detail?.kind === "run_finished") yield* mailbox.runEnded(scopeA, detail);
        dispatcher.clearPendingFallbackReceipt(runId);
        scheduler.releaseActive(runId);
        yield* dispatcher.pumpScheduler;
      });

    /** Lets everything that goes on by itself come to rest. */
    const rest = Effect.gen(function* () {
      for (let calm = 0; calm < 2;) {
        const before = `${world.given.length}:${scheduler.countEndedByQuit(() => false)}`;
        yield* TestClock.adjust("20 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        const next = world.reports.shift();
        if (next !== undefined) yield* report(next);
        const isStarting = scheduler.activeMatching(
          ({ runId }) => runId !== filler && scheduler.isStarting(runId),
        );
        const isCalm =
          next === undefined &&
          isStarting.length === 0 &&
          before === `${world.given.length}:${scheduler.countEndedByQuit(() => false)}`;
        calm = isCalm ? calm + 1 : 0;
      }
    });

    const filler = "filler";
    const fill = Effect.sync(() => {
      if (scheduler.getActive(filler) !== undefined) return;
      scheduler.markStarting({
        scope: scopeA,
        scopeKey,
        chatId: filler,
        runId: filler,
        prompt: "",
        origin: "studio",
        isFromPerson: true,
        target: makeBaseTarget(),
        attachments: [],
        workDir: "",
        resumeGeneration: 0,
      });
    });
    const free = Effect.suspend(() => {
      scheduler.releaseActive(filler);
      return dispatcher.pumpScheduler;
    });
    return { dispatcher, mailbox, scheduler, commit, rest, fill, free, serviceScope };
  });

it.effect(
  "keeps its promises whatever order things happen in",
  () => {
    const { pick } = makeRandom(seed);
    return Effect.gen(function* () {
      const store = yield* StudioStore;
      const world: World = { refuse: "no", working: new Map(), given: [], reports: [] };
      let app = yield* makeApp(store, world);
      let delivered = 0;
      let held = 0;
      let wentOnByReply = 0;
      let handedOver = 0;
      let refused = 0;
      let refusedLater = 0;
      let writtenAndRead = 0;

      const restart = (isOrderly: boolean) =>
        Effect.gen(function* () {
          if (isOrderly) {
            const queued = app.scheduler.releaseQueued(() => false);
            const working = Array.from(world.working, ([runId, chatId]) => ({
              scope: scopeA,
              runId,
              chatId,
            }));
            yield* finalizeTracksAsInterrupted({
              store,
              tracks: [...queued, ...working],
              errorCode: "app_shutdown",
              errorMessage: "Zeke shut down.",
            });
          }
          world.working.clear();
          world.reports.length = 0;
          yield* Scope.close(app.serviceScope, Exit.void);
          yield* store.closeScope(scopeA);
          yield* store.openScope(scopeA);
          app = yield* makeApp(store, world);
          yield* app.mailbox.scopeOpened(scopeA);
        });

      for (let sequence = 0; sequence < sequences; sequence += 1) {
        const madeWith = targetWith(pick(["supervised", "allow_edits"]));
        const { chatId } = yield* store.createChat(scopeA, {
          title: "Thread",
          lastTarget: madeWith,
        });
        const { chatId: other } = yield* store.createChat(scopeA, { title: "Other" });
        // A thread inside this one, with a run of its own to ask it things from.
        const { chat: inside } = yield* store.createChildChat(scopeA, {
          parentChatId: chatId,
          title: "Inside",
        });
        const { run: insideRun } = yield* store.startRun(scopeA, {
          chatId: inside.chatId,
          clientRequestId: randomUUID(),
          prompt: "Work",
          target: madeWith,
        });
        const asked: Array<string> = [];
        const log: Array<string> = [];
        const mail: Array<string> = [];
        /** What the sending run could do, by the message it wrote. */
        const writtenWith = new Map<string, StudioPermissionMode>();
        const givenWith = new Map<string, string>();
        world.refuse = "no";
        world.given.length = 0;
        yield* app.free;
        /** Work was cut off, and the person has not gone on since. */
        let isCutOff = false;
        let hasAsked = false;
        /** They answered a question since, which a restart does not undo. */
        let hasReplied = false;
        let lastMode = madeWith.options.permissionMode;

        const runs = store.listRuns(scopeA, chatId);
        const lastRunWhere = (matches: (run: StudioRun) => boolean) =>
          runs.pipe(Effect.map((all) => all.findLast(matches)));

        const act = (step: Step) =>
          Effect.gen(function* () {
            const workingRunId = Array.from(world.working.keys()).at(-1);
            switch (step) {
              case "mail":
              case "answer": {
                const id = `m${sequence}-${mail.length}`;
                mail.push(id);
                yield* app.mailbox.send(scopeA, {
                  id,
                  fromChatId: step === "mail" ? other : null,
                  toChatId: chatId,
                  kind: "message",
                  body: markOf(id),
                });
                return;
              }
              case "be written to": {
                const id = `m${sequence}-${mail.length}`;
                const target = targetWith(pick(modes));
                const { run } = yield* store.startRun(scopeA, {
                  chatId: other,
                  clientRequestId: randomUUID(),
                  prompt: "Write to it",
                  target,
                });
                const answer = yield* makeStudioSendMessage({
                  store,
                  mailbox: app.mailbox,
                  isChatDeleting: () => false,
                }).sendMessage(
                  {
                    scope: scopeA,
                    chatId: other,
                    runId: run.runId,
                    callKey: id,
                    isActive: () => true,
                    canStillAct: () => true,
                    deadlineAt: Number.MAX_SAFE_INTEGER,
                  },
                  { thread: chatId, message: markOf(id), askedFor: "Write to it" },
                );
                if (answer.ok) {
                  mail.push(id);
                  writtenWith.set(id, target.options.permissionMode);
                } else {
                  assert.strictEqual(answer.error, "not_allowed");
                  refused += 1;
                }
                return;
              }
              case "be asked": {
                const id = `q${sequence}-${asked.length}`;
                asked.push(id);
                yield* app.mailbox.send(scopeA, {
                  id,
                  fromChatId: inside.chatId,
                  fromRunId: insideRun.runId,
                  toChatId: chatId,
                  kind: "question",
                  body: markOf(id),
                });
                return;
              }
              case "ask":
                if (workingRunId !== undefined) {
                  yield* store.askQuestion(scopeA, {
                    id: randomUUID(),
                    fromRunId: workingRunId,
                    onlyPerson: true,
                    body: "Which one?",
                  });
                }
                return;
              case "reply": {
                const [open] = yield* store.listOpenQuestionsForPerson(scopeA, { chatId });
                if (open === undefined) return;
                const id = `m${sequence}-${mail.length}`;
                mail.push(id);
                hasReplied = true;
                const answer = yield* store.answerQuestionAsPerson(scopeA, {
                  id,
                  questionId: open.id,
                  body: markOf(id),
                });
                yield* app.mailbox.saved(scopeA, [answer]);
                return;
              }
              case "send": {
                const target = targetWith(pick(modes), pick(["fake-model-v1", "other-model"]));
                log.push(target.options.permissionMode);
                yield* app.dispatcher.startRun(scopeA, {
                  chatId,
                  clientRequestId: randomUUID(),
                  prompt: "Go",
                  target,
                });
                return;
              }
              case "take back": {
                const queued = yield* lastRunWhere(
                  ({ status, origin }) => status === "queued" && origin === "studio",
                );
                if (queued !== undefined) {
                  yield* app.dispatcher.cancelRun(scopeA, { runId: queued.runId });
                }
                return;
              }
              case "stop":
                if (workingRunId !== undefined) {
                  yield* app.dispatcher.cancelRun(scopeA, { runId: workingRunId });
                }
                return;
              case "finish":
                if (workingRunId !== undefined) {
                  yield* app.commit({
                    _tag: "TextDelta",
                    runId: workingRunId,
                    delta: "Done",
                    createdAt: new Date().toISOString(),
                  });
                  world.reports.push(terminal(workingRunId, "completed"));
                }
                return;
              case "fail after hand-over":
                if (workingRunId !== undefined)
                  world.reports.push(terminal(workingRunId, "failed"));
                return;
              case "refuse in main":
                world.refuse = "main";
                return;
              case "refuse in runner":
                world.refuse = "runner";
                return;
              case "refuse once":
                world.refuse = "once";
                return;
              case "accept":
                world.refuse = "no";
                return;
              case "fill the slots":
                yield* app.fill;
                return;
              case "free the slots":
                yield* app.free;
                return;
              case "quit":
              case "crash":
                isCutOff ||= world.working.size > 0;
                if (world.working.size > 0) hasReplied = false;
                // What the person asked for and had not begun has to be asked for again.
                hasAsked &&= !app.scheduler.isChatBusy(scopeKey, chatId);
                yield* restart(step === "quit");
                return;
              case "retry":
              case "continue": {
                const last = (yield* runs).at(-1);
                if (last?.status === "interrupted") {
                  hasAsked = true;
                  yield* app.dispatcher.recoverRun(scopeA, {
                    chatId,
                    runId: last.runId,
                    clientRequestId: randomUUID(),
                    mode: step,
                  });
                }
                return;
              }
              case "continue with mail":
                if ((app.mailbox.heldMail(scopeA)[chatId] ?? 0) > 0) {
                  hasAsked = true;
                  yield* app.mailbox.personContinued(scopeA, chatId);
                }
            }
          });

        const checkGiven = (given: StartRunPayload) =>
          Effect.gen(function* () {
            const all = yield* runs;
            const at = all.findIndex(({ runId }) => runId === given.runId);
            const run = all[at]!;
            const taken = yield* store.listDeliveredThreadMessages(scopeA, chatId);
            for (const { id, deliveredRunId } of taken) {
              if (deliveredRunId !== run.runId) continue;
              assert.isUndefined(givenWith.get(id), `${id} was delivered twice`);
              givenWith.set(id, run.runId);
              assert.include(given.prompt, markOf(id), `${id} was taken and not given`);
              delivered += 1;
              const written = writtenWith.get(id);
              if (written !== undefined) {
                const read = given.target.options.permissionMode;
                assert.strictEqual(capPermissionMode(read, written), read, `${id} reached too far`);
                writtenAndRead += 1;
              }
            }
            // What an earlier agent may have missed is told again, unless somebody answered or stopped since.
            for (const earlier of all.slice(0, at).toReversed()) {
              if (earlier.startedAt === null) continue;
              const isUnanswered =
                earlier.assistantMessageId === null &&
                (earlier.status === "failed" || earlier.status === "interrupted") &&
                earlier.errorCode !== "user_stop";
              if (!isUnanswered) break;
              for (const { id, deliveredRunId } of taken) {
                const written = writtenWith.get(id) ?? "full_access";
                const read = given.target.options.permissionMode;
                if (deliveredRunId === earlier.runId && capPermissionMode(read, written) === read) {
                  assert.include(given.prompt, markOf(id), `${id} was forgotten`);
                }
              }
            }
            const mode = given.target.options.permissionMode;
            if (run.origin === "delegation") {
              assert.strictEqual(capPermissionMode(mode, lastMode), mode, "A wake widened access");
              assert.isTrue(!isCutOff || hasAsked || hasReplied, "Cut-off work went on by itself");
              if (isCutOff) {
                assert.strictEqual(mode, "supervised", "Access came back without consent");
                assert.isNotNull(run.recoveryOfRunId, "It does not say what it goes on from");
                if (!hasAsked) wentOnByReply += 1;
              }
            }
            lastMode = mode;
            isCutOff = false;
            hasAsked = false;
            hasReplied = false;
          });

        const check = Effect.gen(function* () {
          while (world.given.length > 0) {
            const given = world.given.shift()!;
            assert.strictEqual(given.chatId, chatId);
            yield* checkGiven(given);
          }
          const all = yield* runs;
          const isBusy = app.scheduler.isChatBusy(scopeKey, chatId);
          assert.strictEqual(
            isBusy,
            all.some(({ status }) => !isTerminalRunStatus(status)),
            "A run was left behind",
          );
          const waitingShown = app.mailbox.heldMail(scopeA)[chatId] ?? 0;
          held += waitingShown;
          let cancelled = 0;
          for (const id of mail) {
            const message = (yield* store.getThreadMessage(scopeA, id))!;
            if (message.state === "cancelled") cancelled += 1;
            if (message.stateReason === "more_access") refusedLater += 1;
            if (message.state === "delivered") {
              assert.isTrue(isBusy || givenWith.has(id), `${id} is delivered, but to nobody`);
            }
            if (message.state === "pending") {
              assert.isUndefined(givenWith.get(id), `${id} waits, but was given to an agent`);
              const isShown = waitingShown > 0 || tellingRunOf(all)?.status === "interrupted";
              assert.isTrue(isBusy || isShown, `${id} waits and nothing says so`);
            }
          }
          for (const id of asked) {
            const { question, answer } = (yield* store.getThreadQuestion(scopeA, id))!;
            assert.isNull(answer);
            assert.notStrictEqual(question.state, "cancelled", `${id} was lost`);
            if (question.toChatId === null) handedOver += 1;
            else assert.isTrue(isBusy, `${id} waits on a thread that is not at work`);
          }
          const noted = Object.values(yield* store.countStoppedThreadMessages(scopeA, chatId));
          assert.strictEqual(
            noted.reduce((sum, count) => sum + count, 0),
            cancelled,
            "A message was dropped unseen",
          );
          // Taken back means as if never sent.
          const standing = all.findLast(
            ({ origin, startedAt, errorCode }) =>
              origin === "studio" && !(startedAt === null && errorCode === "user_stop"),
          );
          assert.deepStrictEqual(
            (yield* store.getChat(scopeA, chatId))?.lastTarget,
            standing?.target ?? madeWith,
          );
        });

        const opening = pick(openings);
        for (let at = 0; at < stepsEach; at += 1) {
          const step = opening[at] ?? pick(steps);
          log.push(step);
          yield* act(step).pipe(
            Effect.andThen(Effect.suspend(() => app.rest)),
            Effect.andThen(check),
            Effect.catchDefect((defect) =>
              Effect.die(new Error(`Sequence ${sequence}: ${log.join(", ")}\n${String(defect)}`)),
            ),
          );
        }

        // The next sequence starts with nothing at work, and this one asleep.
        yield* store.updateChat(scopeA, { chatId, status: "archived" });
        world.refuse = "no";
        yield* app.free;
        yield* app.rest;
        yield* app.dispatcher.cancelMatchingRuns(() => true, "chat_archived");
        world.working.clear();
        yield* app.rest;
      }
      // It must have come to what it is about.
      if (sequences >= 100) {
        assert.isAbove(delivered, 75);
        assert.isAbove(held, 25);
        assert.isAbove(wentOnByReply, 2);
        assert.isAbove(handedOver, 75);
        assert.isAbove(refused, 7);
        assert.isAbove(refusedLater, 10);
        assert.isAbove(writtenAndRead, 25);
      }
    }).pipe(Effect.provide(makeStudioHarness({ enabled: false }).layer));
  },
  60_000,
);
