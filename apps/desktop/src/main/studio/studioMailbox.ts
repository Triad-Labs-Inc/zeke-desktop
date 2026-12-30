import {
  capPermissionMode,
  isTerminalRunStatus,
  isThreadMessageFromPerson,
  type RunTarget,
  type StudioChat,
  type StudioPermissionMode,
  type StudioProvider,
  type StudioRun,
  type StudioScope,
  type StudioThreadMessage,
} from "@zeke/shared";
import { generatedUiQuestions, readSavedGeneratedUi } from "@zeke/shared/generatedUi";
import { readStudioAnswer, savedStudioQuestion } from "@zeke/shared/studioQuestions";
import { Effect, type Scope } from "effect";
import { randomUUID } from "node:crypto";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import { type CommittedRunEventDetail, finalizeRunInStore } from "./runnerEventCommitter.ts";
import {
  type AddThreadMessageInput,
  type DecideTalkInput,
  type ReparentChatResult,
  StudioNotFoundError,
  type StopThreadsResult,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioDispatcher } from "./studioDispatch.ts";
import {
  formatMailPrompt,
  pausedByLimitNote,
  type StudioMailItem,
  studioMailLimit,
} from "./studioMailFormat.ts";
import { formatSubThreads, type ReportedFolder } from "./studioReportFormat.ts";
import { scopeKeyOf, type StudioProjection } from "./studioProjection.ts";
import type { QueuedRunEntry, StudioRunScheduler } from "./studioScheduler.ts";
import type { StudioQuestionFeed } from "./studioQuestionFeed.ts";
import type { StudioTalkFeed } from "./studioThreadTalks.ts";
import {
  answersFromPerson,
  hadAgent,
  hasAnswerSince,
  isAfterLimit,
  isGoingOnForNothing,
  lastWordStop,
  maxFailedWakes,
  mayWake,
  messagesWaitingErrorCode,
  nextReaderMode,
  pausedAccessOf,
  pausedRunOf,
  readWakeHistory,
  scopeClosedErrorCode,
  tellingRunOf,
  unansweredRunsBefore,
  wakeTargetOf,
} from "./studioWakeRules.ts";

/**
 * Delivers the messages between Studio threads. The store saves them
 * (`studioThreadMessageOps.ts`); this wakes the thread they are for, or lets
 * its next run take them.
 *
 * - Any run takes what waits for its thread, as late as it can while still
 *   queued. An idle thread is woken with a run of its own (`delegation`),
 *   which holds no words of the person.
 * - `waiting` only says where to look. The database says what waits, so a
 *   chat too many costs a read, and a restart finds the rest.
 * - A thread whose last run was interrupted waits for the person. So does one
 *   that could not be woken a few times: it is given an interrupted run that
 *   says why, which is how a thread asks for the person everywhere else.
 */

export interface StudioMailboxDelays {
  /** Messages that come this close together wake a thread once. */
  readonly wakeMillis: number;
  /** How long a thread that could not be woken rests before the next try, by how often it failed. */
  readonly retryMillis: ReadonlyArray<number>;
}
const defaultDelays: StudioMailboxDelays = { wakeMillis: 250, retryMillis: [2_000, 10_000] };
export type StudioMailForRun =
  /** The run goes on with the prompt it has. */
  | { readonly kind: "none" }
  | { readonly kind: "mail"; readonly promptWith: (request: string) => string }
  /** A woken run with nothing left to say: what woke it was cancelled. */
  | { readonly kind: "nothing_to_say" }
  /** A woken run that may not start before the person goes on, who stopped the thread. */
  | { readonly kind: "kept_by_stop" }
  | { readonly kind: "storage_error" };

/** What the dispatcher tells the mailbox, and asks it. */
export interface StudioMailboxRunHooks {
  /** Gives a queued run what waits for its thread; call it only once the run is about to start. */
  readonly takeFor: (entry: QueuedRunEntry) => Effect.Effect<StudioMailForRun>;
  /**
   * Whether all a woken run was given is the person's own answers, and no other thread's words.
   * Settled as it takes them: a message can be passed on or cancelled later, but was read.
   */
  readonly isWokenByAnswerAlone: (runId: string) => boolean;
  /** The runner has the run's prompt, so its agent may read it from here on. */
  readonly handedOver: (runId: string) => void;
  /** A run ended. */
  readonly runEnded: (scope: StudioScope, ended: EndedRun) => Effect.Effect<void>;
  /** The person stopped the thread's run: what waits for it, and what it asked, is cancelled. */
  readonly threadStopped: (
    scope: StudioScope,
    chatId: string,
    runId: string,
  ) => Effect.Effect<void>;
  /** The person sent a message in a thread, or went on from an interruption. */
  readonly personSpoke: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  /** The person pressed Continue or Retry in a thread, which is speaking there without a word. */
  readonly personWentOn: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  /** A thread may be free again. */
  readonly wakeWaiting: Effect.Effect<void>;
}

type EndedRun = Pick<
  Extract<CommittedRunEventDetail, { readonly kind: "run_finished" }>,
  "run" | "returnedThreadMessages" | "reopenedQuestions" | "reports"
>;

/** What would become of a message saved for a thread now. */
export interface StudioMailOutlook {
  /** What its reader could do; `null` when nothing says yet. */
  readonly mode: StudioPermissionMode | null;
  readonly when:
    /** The thread is at work, or about to be, and reads it after that. */
    | "next"
    /** It waits for its AI account's usage limit to end, and then goes on by itself. */
    | "after_limit"
    /** The thread rests, and is woken for it. */
    | "now"
    /** The thread does not start by itself: the person has to go on in it. */
    | "with_person";
}

export interface StudioMailbox {
  /** Saves a message and wakes the thread it is for. */
  readonly send: (
    scope: StudioScope,
    input: AddThreadMessageInput,
  ) => Effect.Effect<StudioThreadMessage, StudioStoreError>;
  /**
   * Wakes the threads of messages a store operation saved in its own
   * transaction (`createChildChat`'s brief, `finishRun`'s report), and brings
   * the rows of every thread it reached up to date. Call it once that
   * transaction committed; missing it only delays them.
   */
  readonly saved: (
    scope: StudioScope,
    messages: ReadonlyArray<StudioThreadMessage | null>,
  ) => Effect.Effect<void>;
  /**
   * What became of a message, for the thread that sent it; `undefined` when
   * it did not. `not_delivered` is for good: the person stopped the thread it
   * was for.
   */
  readonly deliveryOf: (
    scope: StudioScope,
    fromChatId: string,
    messageId: string,
  ) => Effect.Effect<"waiting" | "delivered" | "not_delivered" | undefined, StudioStoreError>;
}

export interface StudioMailboxDeps {
  readonly store: StudioStoreService;
  readonly scheduler: StudioRunScheduler;
  readonly dispatcher: Pick<
    StudioDispatcher,
    "startRun" | "recordUnstartedRun" | "dropQueuedWakes" | "pumpScheduler"
  >;
  readonly projection: Pick<
    StudioProjection,
    "emitChatPatchesOrInvalidate" | "emitScopePatches" | "emitChangedThreadMail"
  >;
  readonly supervisor: Pick<RunnerSupervisorService, "state" | "start">;
  /** Goes on with the work a usage limit paused in a thread (`studioLimitHolds.ts`). */
  readonly goOnWithPaused?: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  /** Told whenever a question may have opened, moved or closed. */
  readonly questions: Pick<StudioQuestionFeed, "changed">;
  /** Told what became of messages, for the threads that sent them. */
  readonly talks: Pick<StudioTalkFeed, "changed" | "tellAgain">;
  readonly serviceScope: Scope.Scope;
  /**
   * Holds off opening, closing and changing scopes. A wake reads the store
   * only inside it: a read outside could open a closed scope's database again.
   */
  readonly withScopeLock: <A>(work: Effect.Effect<A>) => Effect.Effect<A>;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  /** Whether threads may be woken in it: its crash recovery is over. */
  readonly isScopeReady: (scopeKey: string) => boolean;
  readonly isChatDeleting: (scopeKey: string, chatId: string) => boolean;
  /** Whether a Git action in the thread's folder keeps runs out for now. */
  readonly isGitBusy: (scope: StudioScope, chatId: string) => Effect.Effect<boolean>;
  /** The Git folder of a thread's own, for its report; `undefined` when it has none. */
  readonly folderOf?: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<ReportedFolder | undefined>;
  /** Tests wait less. */
  readonly delays?: StudioMailboxDelays;
}

interface WaitingChat {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly chatId: string;
  /** Wakes that failed since one last reached the agent, unread ones too, for how long to rest. */
  failures: number;
  isScheduled: boolean;
  /** The person pressed Continue, so an interruption no longer holds it back. */
  isAsked: boolean;
  /** The person let the messages for it go on, so the run that reads them is theirs. */
  isLetGoOn: boolean;
}

/** A run that took messages and has not given its prompt to the runner. */
interface Claim {
  readonly scopeKey: string;
  readonly chatId: string;
}

/**
 * Answers `undefined` when the store failed, which never means that nothing
 * is there: whoever reads what waits looks again (`ifFailed`).
 */
const logged = <A>(
  operation: string,
  work: Effect.Effect<A, StudioStoreError>,
  ifFailed: Effect.Effect<unknown> = Effect.void,
): Effect.Effect<A | undefined> =>
  work.pipe(
    Effect.catch((error) =>
      Effect.logError(`Studio mailbox could not ${operation}: ${error["_tag"]}`).pipe(
        Effect.andThen(ifFailed),
        Effect.as(undefined),
      ),
    ),
  );

/** Given for a question that is there, so its answer is not taken for one to something else. */
const unreadQuestion =
  "[Zeke could not read the question just now. Say so if you need it to understand the answer.]";

/** What an answer was to. An answer by ids needs each one's words, more than the options. */
const askedAs = (question: StudioThreadMessage, answer: StudioThreadMessage): string => {
  const reading = readSavedGeneratedUi(savedStudioQuestion(question));
  const questions = reading.status === "ready" ? generatedUiQuestions(reading.spec) : [];
  return questions.length > 1 && readStudioAnswer(answer).outcome === "answered"
    ? questions.map(({ props }) => `${props.id}: ${props.label.slice(0, 80)}`).join("\n")
    : question.body;
};

export const makeStudioMailbox = (deps: StudioMailboxDeps) => {
  const { store, scheduler, projection, supervisor, delays = defaultDelays } = deps;
  const waiting = new Map<string, WaitingChat>();
  const claims = new Map<string, Claim>();
  /** Runs at work that {@link StudioMailboxRunHooks.isWokenByAnswerAlone} is true of. */
  const wokenByAnswer = new Set<string>();
  /** Threads the person wrote in since the app started; kept nowhere else on purpose. */
  const spokenIn = new Set<string>();
  /** Threads whose messages wait for the person (`mayWake`), with how many, by scope. */
  const heldByScope = new Map<string, Map<string, number>>();

  const waitFor = (scope: StudioScope, chatId: string): WaitingChat => {
    const scopeKey = scopeKeyOf(scope);
    const key = `${scopeKey}:${chatId}`;
    const existing = waiting.get(key);
    if (existing !== undefined) return existing;
    const chat: WaitingChat = {
      scope,
      scopeKey,
      chatId,
      failures: 0,
      isScheduled: false,
      isAsked: false,
      isLetGoOn: false,
    };
    waiting.set(key, chat);
    return chat;
  };
  const keyOf = ({ scopeKey, chatId }: Pick<WaitingChat, "scopeKey" | "chatId">): string =>
    `${scopeKey}:${chatId}`;
  const forget = (chat: Pick<WaitingChat, "scopeKey" | "chatId">): void => {
    waiting.delete(keyOf(chat));
  };

  const emitTaken = (
    scope: StudioScope,
    chatId: string,
    runId: string,
    messages: ReadonlyArray<StudioThreadMessage>,
  ): Effect.Effect<void> =>
    projection.emitChatPatchesOrInvalidate(scope, chatId, [
      { kind: "thread_messages_taken", chatId, runId, messages },
    ]);

  /**
   * Gives the person the questions among what waits for a thread that will not
   * read them now, so that no other thread waits on it.
   */
  const askPersonInstead = (
    { scope, chatId }: WaitingChat,
    pending: ReadonlyArray<StudioThreadMessage>,
  ): Effect.Effect<ReadonlyArray<StudioThreadMessage>, StudioStoreError> =>
    Effect.gen(function* () {
      const [others, questions] = [
        pending.filter(({ kind }) => kind !== "question"),
        pending.filter(({ kind }) => kind === "question"),
      ];
      for (const { id } of questions) {
        yield* store.handQuestionToPerson(scope, { questionId: id, askedChatId: chatId });
      }
      if (questions.length > 0) {
        yield* deps.questions.changed(scope);
        yield* reportIfDone(scope, chatId);
      }
      return others;
    });

  /** Says how many messages wait for the person in a thread, `0` once none do. */
  const setHeld = (scope: StudioScope, chatId: string, count: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const scopeKey = scopeKeyOf(scope);
      const held = heldByScope.get(scopeKey) ?? new Map<string, number>();
      if ((held.get(chatId) ?? 0) === count) return Effect.void;
      heldByScope.set(scopeKey, held);
      if (count === 0) held.delete(chatId);
      else held.set(chatId, count);
      return projection.emitScopePatches(scope, [{ kind: "thread_mail_held", chatId, count }]);
    });

  const hasPersonSpokenInTree = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<boolean, StudioStoreError> =>
    store
      .listChatTree(scope, chatId)
      .pipe(
        Effect.map((tree) =>
          tree.some((chat) => spokenIn.has(`${scopeKeyOf(scope)}:${chat.chatId}`)),
        ),
      );

  /** Whether a thread in this one's tree may start on `provider` without the person (`mayWake`). */
  const mayStartOn = (
    scope: StudioScope,
    chatId: string,
    provider: StudioProvider,
  ): Effect.Effect<boolean, StudioStoreError> =>
    // Only one harness needs to know, and every wake asks.
    mayWake(provider, false) ? Effect.succeed(true) : hasPersonSpokenInTree(scope, chatId);

  /**
   * Two threads that one tree held, or that one of them started, come apart: the person's
   * word there since the app started counts for both (`mayWake`).
   */
  const shareSpoken = (scope: StudioScope, one: string, other: string): Effect.Effect<void> =>
    Effect.all([hasPersonSpokenInTree(scope, one), hasPersonSpokenInTree(scope, other)]).pipe(
      Effect.map((spoke) => {
        if (!spoke.includes(true)) return;
        for (const chatId of [one, other]) spokenIn.add(`${scopeKeyOf(scope)}:${chatId}`);
      }),
      (work) => logged("read what the person said", work),
      Effect.asVoid,
    );

  /**
   * Records why the thread cannot be woken as an interrupted run, which waits for the person.
   * When not even that can be saved, the notice of waiting messages asks for them instead.
   */
  const askForPerson = (
    chat: WaitingChat,
    target: RunTarget,
    reason: string,
    count: number,
  ): Effect.Effect<void> =>
    deps.dispatcher
      .recordUnstartedRun(chat.scope, {
        chatId: chat.chatId,
        target,
        errorCode: messagesWaitingErrorCode,
        errorMessage: `Messages from other threads are waiting. ${reason}`,
      })
      .pipe(
        Effect.flatMap((isRecorded) => {
          chat.isAsked = false;
          chat.isLetGoOn = false;
          if (!isRecorded) return setHeld(chat.scope, chat.chatId, count);
          forget(chat);
          return Effect.void;
        }),
      );

  /** What a thread's runs say of the next wake, whatever waits for it. */
  const standingOf = (
    scope: StudioScope,
    { chatId, lastTarget }: StudioChat,
    runs: ReadonlyArray<StudioRun>,
  ) =>
    Effect.gen(function* () {
      const madeWith = yield* store.getMadeWithTarget(scope, chatId);
      const targets = { lastTarget, madeWith };
      const usual = wakeTargetOf(targets, runs);
      const mayStart = usual !== null && (yield* mayStartOn(scope, chatId, usual.provider));
      return { ...readWakeHistory(runs), targets, usual, mayStart };
    });

  /**
   * Refuses what waits from threads that may do less than this one's next run,
   * and answers the ids. `runId` is where the thread says so.
   */
  const refuseOverreach = (
    scope: StudioScope,
    chatId: string,
    mode: StudioPermissionMode,
    runId: string | undefined,
  ): Effect.Effect<ReadonlySet<string>, StudioStoreError> =>
    Effect.gen(function* () {
      const { refused, questionsForPerson } = yield* store.refuseThreadMessages(scope, {
        chatId,
        mode,
      });
      if (questionsForPerson.length > 0) yield* deps.questions.changed(scope);
      if (refused.length > 0) {
        if (runId !== undefined) yield* noteStopped(scope, chatId, runId, refused);
        yield* tellSenders(scope, refused);
        yield* projection.emitChangedThreadMail(scope);
      }
      return new Set(refused.map(({ id }) => id));
    });

  /**
   * Pauses or ends what waits for a thread from others that told each other enough, before
   * anything starts it (`holdAtLimit`). `runId` is where the thread says what was not delivered.
   */
  const holdTalks = (
    scope: StudioScope,
    chatId: string,
    runId: string | undefined,
  ): Effect.Effect<
    {
      readonly taken: ReadonlySet<string>;
      readonly isHeld: boolean;
      readonly isHeldByStop: boolean;
    },
    StudioStoreError
  > =>
    Effect.gen(function* () {
      const { paused, ended, isHeld, isHeldByStop } = yield* store.holdAtLimit(scope, chatId);
      const changed = [...paused, ...ended];
      if (changed.length > 0 || isHeld) {
        if (runId !== undefined) yield* noteStopped(scope, chatId, runId, ended);
        yield* tellSenders(scope, changed);
        yield* projection.emitChangedThreadMail(scope);
      }
      return { taken: new Set(changed.map(({ id }) => id)), isHeld, isHeldByStop };
    });

  /** Starts a run for what waits, unless the thread is busy or waits for the person. */
  const wake = (chat: WaitingChat): Effect.Effect<void, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, scopeKey, chatId } = chat;
      if (!deps.isScopeOpen(scopeKey) || deps.isChatDeleting(scopeKey, chatId)) {
        forget(chat);
        return;
      }
      if (!canWakeNow(chat)) return;
      const stored = yield* store.getChat(scope, chatId);
      // A settled thread is looked at again when it is reopened.
      const isLive =
        stored !== undefined && stored.deletedAt === null && stored.status === "active";
      let pending = isLive ? yield* store.listPendingThreadMessages(scope, chatId) : [];
      if (!isLive || pending.length === 0) {
        forget(chat);
        yield* setHeld(scope, chatId, 0);
        // Somebody else took care of it, and it may have been the last thing left to do here.
        yield* reportIfDone(scope, chatId);
        return;
      }
      if (yield* deps.isGitBusy(scope, chatId)) return;
      const runs = yield* store.listRuns(scope, chatId);
      if (runs.some((run) => !isTerminalRunStatus(run.status))) return;
      const { interrupted, goesOnFrom, needsLeastAccess, failedWakes, usual, mayStart } =
        yield* standingOf(scope, stored, runs);
      const { taken, isHeld, isHeldByStop } = yield* holdTalks(scope, chatId, runs.at(-1)?.runId);
      pending = pending.filter(({ id }) => !taken.has(id));
      if (pending.length === 0) {
        forget(chat);
        yield* setHeld(scope, chatId, 0);
        yield* reportIfDone(scope, chatId);
        return;
      }
      const paused = pausedRunOf(runs);
      const personsAnswers = answersFromPerson(pending);
      if (
        paused !== null &&
        !isHeldByStop &&
        !chat.isAsked &&
        personsAnswers.length === 0 &&
        (yield* mayStartOn(scope, chatId, paused.target.provider))
      ) {
        // The run that goes on with it takes what waits.
        yield* deps.goOnWithPaused?.(scope, chatId) ?? Effect.void;
        return;
      }
      const isHeldBack =
        // Their answer goes through, however many runs others started since they gave it.
        (isHeld && personsAnswers.length === 0) ||
        isHeldByStop ||
        (interrupted !== null &&
          !chat.isAsked &&
          !hasAnswerSince(interrupted, personsAnswers) &&
          // Paused work goes on by itself anyway, so their answer need not be newer.
          (paused === null || personsAnswers.length === 0));
      if (usual === null || !mayStart || isHeldBack) {
        // Looked at again once the person speaks (`personSpoke`). Interrupted work asks for
        // them by itself; anything else would leave the messages waiting unseen. What the thread
        // was asked need not wait for that: they can answer it.
        forget(chat);
        const isAlreadyAsking = tellingRunOf(runs)?.status === "interrupted";
        const others = yield* askPersonInstead(chat, pending);
        yield* setHeld(scope, chatId, isAlreadyAsking ? 0 : others.length);
        return;
      }
      yield* setHeld(scope, chatId, 0);
      // Going on from an interruption starts with the least access, as it does from its own button,
      // but work a limit paused goes on with what it has, also with the person's answer.
      const access =
        personsAnswers.length > 0 && paused !== null
          ? pausedAccessOf(runs, paused)
          : needsLeastAccess
            ? "supervised"
            : usual.options.permissionMode;
      const permissionMode = capPermissionMode(usual.options.permissionMode, access);
      const target: RunTarget = { ...usual, options: { ...usual.options, permissionMode } };
      const refused = yield* refuseOverreach(scope, chatId, permissionMode, runs.at(-1)?.runId);
      pending = pending.filter(({ id }) => !refused.has(id));
      if (pending.length === 0) {
        forget(chat);
        yield* reportIfDone(scope, chatId);
        return;
      }
      if (failedWakes >= maxFailedWakes && !chat.isAsked) {
        const left = yield* askPersonInstead(chat, pending);
        if (left.length === 0) {
          forget(chat);
          return;
        }
        yield* askForPerson(
          chat,
          target,
          runs.at(-1)?.errorMessage ?? "This thread could not start to read them.",
          left.length,
        );
        return;
      }
      const started = yield* deps.dispatcher.startRun(
        scope,
        { chatId, clientRequestId: `mail:${randomUUID()}`, prompt: "", target },
        {
          origin: "delegation",
          parentRunId: pending.find((message) => message.fromRunId !== null)?.fromRunId ?? null,
          clearDraft: false,
          isFromPerson: chat.isAsked || chat.isLetGoOn || personsAnswers.length > 0,
          recoveryOfRunId: goesOnFrom,
        },
      );
      if (started.ok) {
        chat.isAsked = false;
        chat.isLetGoOn = false;
        return;
      }
      // Tried again as it was asked for: the person's Continue holds until a run took it.
      if (started.error === "storage_error" && (yield* tryLater(chat))) return;
      const left = yield* askPersonInstead(chat, pending);
      if (left.length === 0) {
        forget(chat);
        return;
      }
      yield* askForPerson(chat, target, started.message, left.length);
    });

  /** Rests a thread the store failed for, then looks at it again; `false` once that was enough. */
  const tryLater = (chat: WaitingChat): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      if (chat.failures >= maxFailedWakes) return Effect.succeed(false);
      chat.failures += 1;
      return schedule(chat).pipe(Effect.as(true));
    });

  const restMillis = (failures: number): number =>
    delays.retryMillis[failures - 1] ?? delays.wakeMillis;

  const canWakeNow = (chat: WaitingChat): boolean => {
    const { phase, suspended } = supervisor.state();
    return (
      phase === "ready" &&
      !suspended &&
      deps.isScopeReady(chat.scopeKey) &&
      !scheduler.isChatBusy(chat.scopeKey, chat.chatId)
    );
  };

  const schedule = (chat: WaitingChat): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (chat.isScheduled) return Effect.void;
      chat.isScheduled = true;
      return Effect.sleep(restMillis(chat.failures)).pipe(
        Effect.andThen(
          deps.withScopeLock(
            Effect.suspend(() => {
              chat.isScheduled = false;
              // Its scope was closed as it rested, and maybe opened again: what was asked for is over.
              if (waiting.get(keyOf(chat)) !== chat) return Effect.void;
              // Past the last try it stays in `waiting`, for whatever wakes threads next.
              return logged("wake a thread", wake(chat), tryLater(chat));
            }),
          ),
        ),
        Effect.catchCause((cause) => Effect.logError("Studio mailbox failed to wake", cause)),
        Effect.forkIn(deps.serviceScope),
        Effect.asVoid,
      );
    });

  const wakeWaiting: Effect.Effect<void> = Effect.suspend(() =>
    Effect.forEach(
      Array.from(waiting.values()).filter((chat) => !chat.isScheduled && canWakeNow(chat)),
      schedule,
      { discard: true },
    ),
  );

  /** A runner that was never started says nothing when it is ready, so start it for the mail. */
  const startRunnerIfWaiting: Effect.Effect<void> = Effect.suspend(() =>
    waiting.size > 0 && supervisor.state().phase === "idle"
      ? Effect.forkIn(supervisor.start, deps.serviceScope).pipe(Effect.asVoid)
      : Effect.void,
  );

  const lookAt = (scope: StudioScope, chatIds: ReadonlyArray<string>): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (chatIds.length === 0 || !deps.isScopeOpen(scopeKeyOf(scope))) return Effect.void;
      for (const chatId of chatIds) waitFor(scope, chatId);
      return startRunnerIfWaiting.pipe(Effect.andThen(wakeWaiting));
    });

  /** Finds what waits in a scope that was opened; a failed look is tried again like a wake. */
  const lookEverywhere = (scope: StudioScope, failures = 0): Effect.Effect<void> => {
    const lookLater = Effect.sleep(restMillis(failures + 1)).pipe(
      Effect.andThen(
        deps.withScopeLock(
          Effect.suspend(() =>
            deps.isScopeOpen(scopeKeyOf(scope)) ? lookEverywhere(scope, failures + 1) : Effect.void,
          ),
        ),
      ),
      Effect.forkIn(deps.serviceScope),
    );
    return logged(
      "look for messages",
      store
        .listChatsWithPendingThreadMessages(scope)
        .pipe(Effect.flatMap((chatIds) => lookAt(scope, chatIds))),
      failures < maxFailedWakes ? lookLater : undefined,
    ).pipe(Effect.asVoid);
  };

  /** What a thread held for the person may just have been cancelled, and then is not held any more. */
  const recountHeld = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    heldByScope.get(scopeKeyOf(scope))?.has(chatId) === true
      ? logged("count held messages", store.listPendingThreadMessages(scope, chatId)).pipe(
          Effect.flatMap((left) =>
            left === undefined ? Effect.void : setHeld(scope, chatId, left.length),
          ),
        )
      : Effect.void;

  /**
   * Takes up what became of messages between threads: those that no longer have to wait
   * for the person's word go on, and those a Stop ended are not waited for.
   */
  const goOnWith = (
    scope: StudioScope,
    released: ReadonlyArray<StudioThreadMessage>,
  ): Effect.Effect<void> =>
    tellSenders(scope, released).pipe(
      Effect.andThen(projection.emitChangedThreadMail(scope)),
      Effect.andThen(
        Effect.forEach(
          new Set(
            released.flatMap(({ state, toChatId }) =>
              state === "cancelled" && toChatId !== null ? [toChatId] : [],
            ),
          ),
          (chatId) => recountHeld(scope, chatId).pipe(Effect.andThen(reportIfDone(scope, chatId))),
          { discard: true },
        ),
      ),
      Effect.andThen(
        lookAt(
          scope,
          released.flatMap(({ state, toChatId }) =>
            state === "pending" && toChatId !== null ? [toChatId] : [],
          ),
        ),
      ),
    );

  /**
   * Takes out of the queue what agents started in threads the person's Stop reaches only now,
   * by a move or by Stop on "Keep going?". It would wait for its account, maybe for hours, and
   * say that it goes on then, only to start nothing (`takeFor`).
   */
  const dropWakesKeptByStop = (scope: StudioScope): Effect.Effect<void> =>
    Effect.suspend(() => {
      const scopeKey = scopeKeyOf(scope);
      const queued = scheduler.queuedMatching(
        (entry) =>
          entry.scopeKey === scopeKey && entry.origin === "delegation" && !entry.isFromPerson,
      );
      if (queued.length === 0) return Effect.void;
      return Effect.forEach(
        new Set(queued.map(({ chatId }) => chatId)),
        (chatId) =>
          logged(
            "end what a Stop keeps",
            Effect.gen(function* () {
              if (!(yield* store.isHeldByStop(scope, chatId))) return;
              yield* deps.dispatcher.dropQueuedWakes(scope, chatId, { onlyAgents: true });
              yield* lookAt(scope, [chatId]);
            }),
          ),
        { discard: true },
        // Says who waits now, and looks after the work a limit paused among it.
      ).pipe(Effect.andThen(deps.dispatcher.pumpScheduler));
    });

  const releasePaused = (scope: StudioScope): Effect.Effect<void> =>
    logged("let paused messages go on", store.releasePausedMessages(scope)).pipe(
      Effect.flatMap((released = []) => goOnWith(scope, released)),
    );

  const personSpoke = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const scopeKey = scopeKeyOf(scope);
      spokenIn.add(`${scopeKey}:${chatId}`);
      return releasePaused(scope).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            lookAt(scope, [chatId, ...(heldByScope.get(scopeKey)?.keys() ?? [])]),
          ),
        ),
      );
    });

  const personWentOn = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    logged("note that the person went on", store.notePersonSpoke(scope, chatId)).pipe(
      Effect.andThen(personSpoke(scope, chatId)),
    );

  const saved = (
    scope: StudioScope,
    messages: ReadonlyArray<StudioThreadMessage | null>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* projection.emitChangedThreadMail(scope);
      for (const message of messages) {
        // An answer of the person's is a message of theirs like any other.
        if (message !== null && message.toChatId !== null && isThreadMessageFromPerson(message)) {
          yield* deps.dispatcher.dropQueuedWakes(scope, message.toChatId, { onlyAgents: true });
          yield* personSpoke(scope, message.toChatId);
        }
      }
      yield* lookAt(
        scope,
        // A question to the person wakes no thread; their answer does.
        messages.flatMap((message) => message?.toChatId ?? []),
      );
    });

  /**
   * What waited for a thread was cancelled, refused or paused, or what it sent waits
   * for the person no longer. Its work may be over only now, and the thread above
   * has to hear of it.
   */
  const reportIfDone = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    logged("save reports", store.saveDueReports(scope, chatId)).pipe(
      Effect.flatMap((reports = []) =>
        reports.length === 0 ? Effect.void : saved(scope, reports),
      ),
    );

  /** Says what became of messages where they were sent, for whom that may be the end of the work. */
  const tellSenders = (
    scope: StudioScope,
    messages: ReadonlyArray<StudioThreadMessage>,
  ): Effect.Effect<void> =>
    deps.talks
      .changed(scope, messages)
      .pipe(
        Effect.andThen(
          Effect.forEach(
            new Set(
              messages.flatMap(({ kind, state, stateReason, fromChatId }) =>
                kind === "message" && !(state === "pending" && stateReason === "paused")
                  ? (fromChatId ?? [])
                  : [],
              ),
            ),
            (chatId) => reportIfDone(scope, chatId),
            { discard: true },
          ),
        ),
      );

  /** Shows under a run the person stopped how many messages went undelivered with it. */
  const noteStopped = (
    scope: StudioScope,
    chatId: string,
    runId: string,
    messages: ReadonlyArray<StudioThreadMessage>,
  ): Effect.Effect<void> => {
    const undelivered = messages.filter(({ state }) => state === "cancelled");
    return undelivered.length === 0
      ? Effect.void
      : logged(
          "note undelivered messages",
          Effect.gen(function* () {
            yield* store.noteStoppedThreadMessages(
              scope,
              runId,
              undelivered.map(({ id }) => id),
            );
            const count = (yield* store.countStoppedThreadMessages(scope, chatId))[runId] ?? 0;
            yield* projection.emitChatPatchesOrInvalidate(scope, chatId, [
              { kind: "thread_messages_stopped", chatId, runId, count },
            ]);
          }),
        ).pipe(Effect.asVoid);
  };

  /**
   * What waits for a stopped thread goes; the store sees to the questions it asked. Only as it
   * is stopped, never once its run has ended: what came in between is new work for it.
   */
  const cancelFor = (scope: StudioScope, chatId: string, runId: string): Effect.Effect<void> =>
    logged(
      "cancel messages",
      Effect.gen(function* () {
        const cancelled = yield* store.cancelPendingThreadMessages(scope, {
          toChatIds: [chatId],
          byPerson: true,
        });
        yield* noteStopped(scope, chatId, runId, cancelled);
        yield* tellSenders(scope, cancelled);
        // Another thread's question outlives the thread it was for.
        yield* deps.questions.changed(scope);
        yield* setHeld(scope, chatId, 0);
        yield* reportIfDone(scope, chatId);
        // Also the rows of threads elsewhere, which wait to hear about a message no longer.
        yield* projection.emitChangedThreadMail(scope);
      }),
    ).pipe(Effect.asVoid);

  /** What follows from `stopThreads`, once its transaction committed. */
  const threadsStopped = (scope: StudioScope, stopped: StopThreadsResult): Effect.Effect<void> =>
    logged(
      "tell of stopped threads",
      Effect.gen(function* () {
        const runOf = new Map(
          [...stopped.runs, ...stopped.recorded].map(({ chatId, runId }) => [chatId, runId]),
        );
        const byChat = Map.groupBy(stopped.messages, ({ toChatId }) => toChatId);
        for (const [chatId, messages] of byChat) {
          if (chatId === null) continue;
          // One that rested says so under its last run.
          const runId = runOf.get(chatId) ?? (yield* store.listRuns(scope, chatId)).at(-1)?.runId;
          if (runId !== undefined) yield* noteStopped(scope, chatId, runId, messages);
          yield* setHeld(scope, chatId, 0);
        }
        yield* tellSenders(scope, stopped.messages);
        yield* deps.questions.changed(scope);
        yield* saved(scope, stopped.reports);
      }),
    ).pipe(Effect.asVoid);

  const runEnded = (
    scope: StudioScope,
    { run, returnedThreadMessages: returned, reopenedQuestions, reports }: EndedRun,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      wokenByAnswer.delete(run.runId);
      if (!deps.isScopeOpen(scopeKeyOf(scope))) return;
      yield* projection.emitChangedThreadMail(scope);
      claims.delete(run.runId);
      const isWake = run.origin === "delegation";
      if (returned.length > 0) {
        yield* tellSenders(scope, returned);
        yield* emitTaken(scope, run.chatId, run.runId, []);
        waitFor(scope, run.chatId);
      }
      for (const { state, toChatId } of reopenedQuestions) {
        if (state === "pending" && toChatId !== null) waitFor(scope, toChatId);
      }
      yield* deps.questions.changed(scope);
      yield* noteStopped(scope, run.chatId, run.runId, returned);
      if (reports.length > 0) yield* saved(scope, reports);
      const chat = waiting.get(`${scopeKeyOf(scope)}:${run.chatId}`);
      if (chat !== undefined) {
        const wakeFailed =
          isWake && (run.status === "failed" || run.status === "interrupted") && !hadAgent(run);
        chat.failures = wakeFailed ? chat.failures + 1 : 0;
      }
      if (isWake && !hadAgent(run)) {
        // It counted towards a limit while it was about to begin, so what that held may go on.
        yield* releasePaused(scope);
        yield* lookAt(scope, Array.from(heldByScope.get(scopeKeyOf(scope))?.keys() ?? []));
      }
      yield* wakeWaiting;
    });

  const readItems = (
    scope: StudioScope,
    messages: ReadonlyArray<StudioThreadMessage>,
  ): Effect.Effect<ReadonlyArray<StudioMailItem>> =>
    Effect.forEach(
      messages,
      (message) =>
        message.kind === "report" && message.fromChatId !== null && deps.folderOf !== undefined
          ? deps
              .folderOf(scope, message.fromChatId)
              .pipe(Effect.map((folder) => ({ message, folder })))
          : message.kind !== "answer" || message.inReplyTo === null
            ? Effect.succeed({ message })
            : logged(
                "read a question",
                store.getThreadMessage(scope, message.inReplyTo).pipe(
                  Effect.map((question) => ({
                    message,
                    question: question === undefined ? undefined : askedAs(question, message),
                  })),
                ),
              ).pipe(Effect.map((item) => item ?? { message, question: unreadQuestion })),
      { concurrency: 4 },
    );

  /** What a run's agent is told of the threads under its own; `null` when there is nothing to. */
  const readSubThreads = (
    scope: StudioScope,
    { chatId, runId }: Pick<QueuedRunEntry, "chatId" | "runId">,
    hasMail: boolean,
  ): Effect.Effect<string | null> =>
    logged(
      "read the threads under one",
      Effect.gen(function* () {
        const children = yield* store.listChatChildren(scope, chatId);
        const heldBack = yield* store.listHeldBackThreads(scope, runId);
        const stoppedWith = heldBack.filter(({ isNews }) => isNews);
        // The person's own message needs no news of threads that go on as they did.
        if (stoppedWith.length === 0 && (children.length === 0 || !hasMail)) return null;
        // Nothing comes from these, though one may look at work until it has ended.
        const isSilent = new Set(heldBack.map((stopped) => stopped.chatId));
        const heard = children.filter((child) => !isSilent.has(child.chatId));
        const situations = yield* store.describeThreads(
          scope,
          heard.map((child) => child.chatId),
          { tells: chatId },
        );
        return formatSubThreads({
          standing: heard.flatMap((child) => {
            const status = situations.get(child.chatId)?.status;
            return status === undefined ? [] : [{ title: child.title, status }];
          }),
          stoppedWith,
        });
      }),
    ).pipe(Effect.map((note) => note ?? null));

  const runHooks: StudioMailboxRunHooks = {
    takeFor: (entry) =>
      Effect.gen(function* () {
        const { scope, chatId, runId } = entry;
        // Whatever the person asked to go on with, this run is it.
        const waited = waiting.get(`${entry.scopeKey}:${chatId}`);
        if (waited !== undefined) {
          waited.isAsked = false;
          waited.isLetGoOn = false;
        }
        // Stopped since it was queued: what woke it waits for the person now, as `wake` will say.
        if (entry.origin === "delegation" && (yield* store.isHeldByStop(scope, chatId))) {
          waitFor(scope, chatId);
          return { kind: "kept_by_stop" as const };
        }
        const runs = yield* store.listRuns(scope, chatId);
        if (isGoingOnForNothing(runs, runId)) {
          waitFor(scope, chatId);
          return { kind: "nothing_to_say" as const };
        }
        const delivered = yield* store.listDeliveredThreadMessages(scope, chatId);
        const unanswered = unansweredRunsBefore(runs, runId);
        const mode = entry.target.options.permissionMode;
        const fromBelow = yield* store.listMessagesFromBelow(scope, { chatId, mode });
        const before = delivered.filter(
          ({ id, kind, deliveredRunId }) =>
            deliveredRunId !== null &&
            unanswered.has(deliveredRunId) &&
            !(fromBelow.has(id) && (kind === "message" || kind === "answer")),
        );
        const hearingPerson = new Set(
          delivered.filter(isThreadMessageFromPerson).map(({ deliveredRunId }) => deliveredRunId),
        );
        // The run's own mode is what counts, whatever the thread's was when a message was sent.
        yield* refuseOverreach(scope, chatId, mode, runId);
        const taken = yield* store.claimThreadMessages(scope, runId, undefined, studioMailLimit);
        if (taken.length > 0) {
          claims.set(runId, { scopeKey: entry.scopeKey, chatId });
          yield* emitTaken(scope, chatId, runId, taken);
          yield* projection.emitChangedThreadMail(scope);
          yield* deps.talks.changed(scope, taken);
        }
        const given = [...before, ...taken];
        if (
          entry.origin === "delegation" &&
          given.length > 0 &&
          answersFromPerson(given).length === given.length
        ) {
          wokenByAnswer.add(runId);
        }
        // From here on nothing may fail: the run holds the messages.
        const left =
          (yield* logged("count messages", store.listPendingThreadMessages(scope, chatId))) ?? [];
        if (left.length > 0) waitFor(scope, chatId);
        yield* setHeld(scope, chatId, 0);
        const closedQuestions =
          (yield* logged("read closed questions", store.listLostQuestions(scope, runId))) ?? [];
        const note =
          entry.origin === "delegation" && isAfterLimit(runs, runId) ? pausedByLimitNote : null;
        const hasNoMail = taken.length + before.length === 0;
        const subThreads = yield* readSubThreads(scope, entry, !hasNoMail);
        const hasNoNews = closedQuestions.length === 0 && subThreads === null;
        if (hasNoMail && note !== null) {
          const news = subThreads === null ? note : `${note}\n\n${subThreads}`;
          return { kind: "mail" as const, promptWith: () => news };
        }
        if (hasNoMail && (entry.origin === "delegation" || hasNoNews)) {
          return entry.origin === "delegation"
            ? { kind: "nothing_to_say" as const }
            : { kind: "none" as const };
        }
        const read = (messages: ReadonlyArray<StudioThreadMessage>) =>
          readItems(scope, messages).pipe(
            Effect.map((items) =>
              items.map((item) => ({ ...item, isFromBelow: fromBelow.has(item.message.id) })),
            ),
          );
        const items = yield* read(taken);
        const beforeItems = yield* read(before);
        const chat = yield* logged("read a thread", store.getChat(scope, chatId));
        const stoppedRun = lastWordStop(runs, runId, hearingPerson);
        const stop =
          stoppedRun === null
            ? undefined
            : ((yield* logged(
                "read who stopped a thread",
                store.whoStopped(scope, stoppedRun.runId),
              )) ?? { by: "person" as const, at: stoppedRun.finishedAt ?? "" });
        const parentChatId = chat?.parentChatId ?? null;
        /** What the thread above asked for since the Stop, also of runs before this one. */
        const workSince =
          stop === undefined || parentChatId === null
            ? []
            : [...delivered, ...taken].filter(
                ({ kind, fromChatId, createdAt }) =>
                  kind === "message" && fromChatId === parentChatId && createdAt >= stop.at,
              );
        return {
          kind: "mail" as const,
          promptWith: (request: string) =>
            (note === null ? "" : `${note}\n\n`) +
            formatMailPrompt({
              items,
              givenBefore: beforeItems,
              leftWaiting: left.length,
              closedQuestions,
              subThreads,
              parentChatId,
              request: request.trim() === "" ? null : request,
              stop: stop === undefined ? null : { ...stop, workSince },
            }),
        };
      }).pipe(
        Effect.catch((error) =>
          Effect.logError(`Studio mailbox could not read messages: ${error["_tag"]}`).pipe(
            Effect.as({ kind: "storage_error" as const }),
          ),
        ),
      ),

    isWokenByAnswerAlone: (runId) => wokenByAnswer.has(runId),

    handedOver: (runId) => {
      claims.delete(runId);
    },

    runEnded,

    threadStopped: cancelFor,

    personSpoke,

    personWentOn,

    wakeWaiting,
  };

  return {
    ...runHooks,

    send: (scope: StudioScope, input: AddThreadMessageInput) =>
      Effect.suspend(() =>
        deps.isScopeOpen(scopeKeyOf(scope))
          ? store.addThreadMessage(scope, input)
          : Effect.fail(
              new StudioNotFoundError({ entity: "chat", id: input.toChatId ?? "the person" }),
            ),
      ).pipe(Effect.tap((message) => saved(scope, [message]))),

    saved,

    deliveryOf: (scope: StudioScope, fromChatId: string, messageId: string) =>
      Effect.suspend(() =>
        deps.isScopeOpen(scopeKeyOf(scope))
          ? store.getThreadMessage(scope, messageId)
          : Effect.undefined,
      ).pipe(
        Effect.map((message) =>
          message === undefined || message.fromChatId !== fromChatId
            ? undefined
            : message.state === "pending"
              ? ("waiting" as const)
              : message.state === "delivered"
                ? ("delivered" as const)
                : ("not_delivered" as const),
        ),
      ),

    /** What would become of a message for this thread, which must be live and active. */
    outlookOf: (
      scope: StudioScope,
      chat: StudioChat,
    ): Effect.Effect<StudioMailOutlook, StudioStoreError> =>
      Effect.gen(function* () {
        const runs = yield* store.listRuns(scope, chat.chatId);
        const { interrupted, failedWakes, targets, mayStart } = yield* standingOf(
          scope,
          chat,
          runs,
        );
        const isBusy = runs.some((run) => !isTerminalRunStatus(run.status));
        const isHeld = yield* store.isTreeAtLimit(scope, chat.chatId);
        const situation = (yield* store.describeThreads(scope, [chat.chatId])).get(chat.chatId);
        return {
          mode: nextReaderMode(targets, runs),
          when: isHeld
            ? "with_person"
            : situation?.status === "waiting_for_usage_limit"
              ? "after_limit"
              : isBusy
                ? "next"
                : interrupted !== null || !mayStart || failedWakes >= maxFailedWakes
                  ? "with_person"
                  : "now",
        };
      }),

    /** Takes up what a store operation saved or let go on, once its transaction committed. */
    goOnWith,

    /**
     * The person said whether paused threads may go on. `false` when what they were shown is
     * not so any more: nothing changed, and the window is shown what is.
     */
    decideTalk: (
      scope: StudioScope,
      input: DecideTalkInput,
    ): Effect.Effect<boolean, StudioStoreError> =>
      Effect.gen(function* () {
        const { kind, chatIds } = input;
        const [top] = chatIds;
        // A tree also asks where a message to it is from, and that thread is not let go on.
        const asking = kind === "tree" ? chatIds.slice(0, 1) : chatIds;
        const inTree =
          kind === "tree" && top !== undefined ? yield* store.listChatTree(scope, top) : [];
        const mayGoOn = new Set([...asking, ...inTree.map(({ chatId }) => chatId)]);
        const held = [...(heldByScope.get(scopeKeyOf(scope))?.keys() ?? [])].filter((chatId) =>
          mayGoOn.has(chatId),
        );
        const decided = yield* store.decideTalk(scope, input);
        if (decided === undefined) {
          yield* deps.talks.tellAgain(scope);
          return false;
        }
        if (input.decision === "keep_going") {
          const letGoOn = decided.flatMap(({ state, toChatId }) =>
            state === "pending" && toChatId !== null ? [toChatId] : [],
          );
          for (const chatId of [...asking, ...letGoOn]) {
            spokenIn.add(`${scopeKeyOf(scope)}:${chatId}`);
          }
          for (const chatId of [...letGoOn, ...held]) waitFor(scope, chatId).isLetGoOn = true;
        }
        yield* goOnWith(scope, decided);
        if (input.decision === "stop") yield* dropWakesKeptByStop(scope);
        yield* wakeWaiting;
        return true;
      }),

    /**
     * A thread was settled. It reads nothing, so nobody needs to say whether a message to it may
     * go on, nor is one held for them there, and its end may have saved reports.
     */
    threadSettled: (scope: StudioScope): Effect.Effect<void> =>
      releasePaused(scope).pipe(
        Effect.andThen(lookEverywhere(scope)),
        Effect.andThen(
          Effect.suspend(() =>
            lookAt(scope, Array.from(heldByScope.get(scopeKeyOf(scope))?.keys() ?? [])),
          ),
        ),
      ),

    /** A thread is gone: what it had sent waits for nobody's word, and what it was sent is lost. */
    threadDeleted: (
      scope: StudioScope,
      sentToIt: ReadonlyArray<StudioThreadMessage>,
    ): Effect.Effect<void> =>
      releasePaused(scope).pipe(Effect.andThen(tellSenders(scope, sentToIt))),

    startedOnItsOwn: (scope: StudioScope, chatId: string, startedId: string): Effect.Effect<void> =>
      shareSpoken(scope, chatId, startedId),

    /**
     * The person moved a thread out of `oldParentId`'s or under another one. What waited
     * for a thread, or for the person, may go on or end in its new tree.
     */
    threadMoved: (
      scope: StudioScope,
      chatId: string,
      oldParentId: string | null,
      moved: Pick<ReparentChatResult, "reports" | "questionsForPerson">,
    ): Effect.Effect<void> =>
      (oldParentId === null ? Effect.void : shareSpoken(scope, chatId, oldParentId)).pipe(
        Effect.andThen(releasePaused(scope)),
        Effect.andThen(dropWakesKeptByStop(scope)),
        Effect.andThen(saved(scope, [...moved.reports, ...moved.questionsForPerson])),
        Effect.andThen(
          Effect.suspend(() =>
            lookAt(scope, [...(heldByScope.get(scopeKeyOf(scope))?.keys() ?? [])]),
          ),
        ),
        Effect.andThen(deps.questions.changed(scope)),
        Effect.andThen(deps.talks.changed(scope, [])),
      ),

    mayStart: mayStartOn,

    /** Before paused work goes on: whether the person's Stop keeps it, once `holdTalks` was done. */
    isKeptByStop: (scope: StudioScope, chatId: string): Effect.Effect<boolean, StudioStoreError> =>
      holdTalks(scope, chatId, undefined).pipe(Effect.map(({ isHeldByStop }) => isHeldByStop)),

    threadsStopped,

    /** How many messages wait for the person, by thread; threads with none are left out. */
    heldMail: (scope: StudioScope): Readonly<Record<string, number>> =>
      Object.fromEntries(heldByScope.get(scopeKeyOf(scope)) ?? []),

    /** Finds what waited while the scope was closed. */
    scopeOpened: (scope: StudioScope): Effect.Effect<void> =>
      // The app may have gone away between the person's word and what it lets go on.
      releasePaused(scope).pipe(Effect.andThen(lookEverywhere(scope))),

    /** After a change that may have saved reports without saying whose: a thread was deleted. */
    lookForAll: (scope: StudioScope): Effect.Effect<void> => lookEverywhere(scope),

    /** Looks again at a thread that could not be woken for a while: it was settled, or being deleted. */
    lookAgain: (scope: StudioScope, chatId: string): Effect.Effect<void> => lookAt(scope, [chatId]),

    /**
     * The person pressed Continue on messages that wait for them; `false` when
     * nothing says what the thread runs on, so they have to choose first.
     */
    personContinued: (
      scope: StudioScope,
      chatId: string,
    ): Effect.Effect<boolean, StudioStoreError> =>
      Effect.gen(function* () {
        const chat = yield* store.getChat(scope, chatId);
        if (chat === undefined) {
          return yield* new StudioNotFoundError({ entity: "chat", id: chatId });
        }
        const { usual } = yield* standingOf(scope, chat, yield* store.listRuns(scope, chatId));
        if (usual === null) {
          return false;
        }
        waitFor(scope, chatId).isAsked = true;
        yield* personWentOn(scope, chatId);
        return true;
      }),

    /**
     * Puts back what runs took that are dropped before they reached the
     * runner, without being ended: their scope closes, or their thread goes.
     */
    dropUnstarted: (scope: StudioScope, chatId?: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const scopeKey = scopeKeyOf(scope);
        for (const [runId, claim] of Array.from(claims)) {
          if (claim.scopeKey !== scopeKey || (chatId !== undefined && claim.chatId !== chatId)) {
            continue;
          }
          claims.delete(runId);
          wokenByAnswer.delete(runId);
          yield* finalizeRunInStore(store, scope, {
            runId,
            status: "interrupted",
            errorCode: scopeClosedErrorCode,
            errorMessage: null,
            finishedAt: new Date().toISOString(),
            neverReachedAgent: true,
          });
          waitFor(scope, claim.chatId);
        }
        if (chatId === undefined) {
          for (const chat of Array.from(waiting.values())) {
            if (chat.scopeKey === scopeKey) forget(chat);
          }
          heldByScope.delete(scopeKey);
        } else {
          yield* setHeld(scope, chatId, 0);
          yield* projection.emitChangedThreadMail(scope);
        }
      }),
  };
};

export type StudioMailboxService = ReturnType<typeof makeStudioMailbox>;
