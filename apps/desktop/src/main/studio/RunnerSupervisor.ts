import {
  type ConnectionCatalog,
  type ConnectionToolResponse,
  defaultRunnerLimits,
  type MainToRunnerEnvelope,
  type MainToRunnerMessage,
  type ProviderSetupResult,
  type RunnerProviderCapability,
  RunnerToMainEnvelope,
  type RunnerToMainMessage,
  type StudioDocumentOpResponse,
  type StudioProvider,
  type StudioScope,
  studioRunnerProtocolVersion,
  type ZekeToolResponse,
} from "@zeke/shared";
import { Context, Effect, Layer, Schema } from "effect";
import { connectionApprovalOf } from "../../connectionApproval.ts";
import { makeEpochPgidRegistry } from "./pgidRegistry.ts";
import { makeDurableAckTracker } from "./runnerAckTracker.ts";
import {
  type CommittedRunEventDetail,
  commitRunPayload,
  finalizeTracksAsInterrupted,
  type IsPausedByLimit,
  type LimitToSave,
  type ProviderSessionBindingPolicy,
} from "./runnerEventCommitter.ts";
import { makeRunnerMainQuestions } from "./runnerMainQuestions.ts";
import { makeRunnerPowerLifecycle } from "./runnerPowerLifecycle.ts";
import {
  type LivenessAnswer,
  makeCrashBackoffController,
  makeProbeChannel,
  safeErrorTag,
} from "./runnerSupervisorControls.ts";
import {
  type ActiveRunTrack,
  type ConnectionCaller,
  type ConnectionCallHandler,
  type InFlightRunCallTracker,
  makeInFlightRunCallTracker,
  type RunnerProcessHandle,
  type RunnerSupervisorOptions,
  type RunnerSupervisorPhase,
  type RunnerSupervisorService,
  type RunnerSupervisorState,
  type SignInPage,
  studioTitleProbeTimeoutMillis,
  type SupervisedStudioEvent,
  type VerifiedRunCaller,
  type ZekeToolCallHandler,
} from "./runnerSupervisorTypes.ts";
import {
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStore,
} from "./store/StudioStore.ts";

/**
 * Supervises the single long-lived Studio utility process (`runner.js`) from
 * Electron's Main process.
 *
 * Guarantees:
 * - Versioned, epoch-fenced handshake (`Hello` -> `Initialize(epoch, limits)` -> `Ready`).
 * - Process generation fencing: every spawn and unexpected exit advances `epoch`
 *   synchronously so stale-generation messages and exits are ignored.
 * - Cumulative `Ack(seq)` is emitted ONLY after durable SQLite commit succeeds.
 * - Tracks child PGIDs per `(epoch, runId)` (rejecting `pgid <= 1`, own/parent
 *   PID, and the runner's own PID), acknowledging `ChildRegisteredAck` before
 *   prompts run and reaping survivors on crash, sleep-stall, or shutdown.
 * - Synchronously fences crashes, drains pre-crash commits before marking
 *   remaining active runs `interrupted`, orphans unsettled approvals
 *   (preserving decisions), and respawns with bounded backoff + circuit breaker.
 */

export {
  defaultRunnerLimits,
  type ActiveRunTrack,
  type RunnerProcessFactory,
  type RunnerProcessHandle,
  type RunnerSupervisorOptions,
  type RunnerSupervisorPhase,
  type RunnerSupervisorService,
  type RunnerSupervisorState,
  type StartRunPayload,
  type SupervisedStudioEvent,
} from "./runnerSupervisorTypes.ts";

const decodeRunnerEnvelope = Schema.decodeUnknownSync(RunnerToMainEnvelope);

/** Past the runner's own limits, so its plainer timeout message arrives first. */
const providerSetupTimeoutMillis = 12 * 60 * 1_000;

const signInCodeTimeoutMillis = 10_000;
const signInCodeUnanswered = "Studio could not pass that code on. Try again.";

const setupInterrupted: ProviderSetupResult = {
  outcome: "failed",
  message: "Studio's helper stopped before setup finished. Try again.",
};

/** A call may wait for the person, so an agent can have many open. The runner holds the same limits. */
const maxConnectionCallsPerRun = 32;
const maxConnectionCalls = 512;
const noConnectionTools: ConnectionCatalog = { tools: [], notice: null };

const makeRunnerSupervisor = (options: RunnerSupervisorOptions) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const effectContext = yield* Effect.context();
    const runPromise = Effect.runPromiseWith(effectContext);
    const runSync = Effect.runSyncWith(effectContext);
    const limits = options.limits ?? defaultRunnerLimits;
    const livenessTimeoutMillis = options.livenessTimeoutMillis ?? 3_000;
    const forgetStopTimeoutMillis = options.forgetStopTimeoutMillis ?? 1_500;
    const ackRetryBaseMillis = options.ackRetryBaseMillis ?? 50;
    const ackRetryMaxMillis = options.ackRetryMaxMillis ?? 2_000;
    const pgids = makeEpochPgidRegistry(options.pgidKillGraceMillis ?? 500);
    const crashBackoff = makeCrashBackoffController({
      baseBackoffMillis: options.baseBackoffMillis ?? 250,
      maxBackoffMillis: options.maxBackoffMillis ?? 4_000,
      circuitMaxCrashes: options.circuitBreakerMaxCrashes ?? 5,
      circuitWindowMillis: options.circuitBreakerWindowMillis ?? 60_000,
    });

    let phase: RunnerSupervisorPhase = "idle";
    let epoch = 0;
    let mainSeq = 0;
    let currentRunnerPid: number | undefined;
    let currentProcess: RunnerProcessHandle | undefined;
    let unsubMessage: (() => void) | undefined;
    let unsubExit: (() => void) | undefined;
    let shutdownResolver: (() => void) | undefined;
    let shutdownInFlight: Promise<void> | undefined;
    let recoveryInFlight: Promise<void> = Promise.resolve();
    let commitChain: Promise<void> = Promise.resolve();

    const activeRuns = new Map<string, ActiveRunTrack>();
    const overflowedRuns = new Map<string, { readonly code: string; readonly message: string }>();
    const forgetStopWaiters = new Map<string, () => void>();
    const inFlightForgets = new Map<string, Promise<void>>();
    const docOpTracker = makeInFlightRunCallTracker();
    const zekeToolTracker = makeInFlightRunCallTracker();
    const connectionTracker = makeInFlightRunCallTracker(
      maxConnectionCallsPerRun,
      maxConnectionCalls,
    );
    const catalogTracker = makeInFlightRunCallTracker(maxConnectionCallsPerRun, maxConnectionCalls);
    /** By request; aborting one says that the agent waits no longer. */
    const connectionRequests = new Map<
      string,
      { readonly runId: string; readonly leave: AbortController }
    >();
    const drainRunCalls = async () => {
      await Promise.all(
        [docOpTracker, zekeToolTracker, connectionTracker, catalogTracker].map((tracker) =>
          tracker.drainAll(),
        ),
      );
    };
    const listeners = new Set<(event: SupervisedStudioEvent) => void>();
    const readyWaiters = new Set<(ready: boolean) => void>();

    const resolveAllForgetStopWaiters = () => {
      for (const resolve of Array.from(forgetStopWaiters.values())) {
        resolve();
      }
      forgetStopWaiters.clear();
    };

    const isShuttingDownOrStopped = () => phase === "shutting_down" || phase === "stopped";

    const logSupervisorError = (context: string, error: unknown) => {
      runSync(Effect.logError(`RunnerSupervisor ${context} failed: ${safeErrorTag(error)}`));
    };

    const notify = (event: SupervisedStudioEvent) => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Listener errors never break supervision.
        }
      }
    };

    const currentState = (): RunnerSupervisorState => ({
      phase,
      epoch,
      suspended: powerLifecycle.isSuspended(),
      activeRunCount: activeRuns.size,
      trackedPgidCount: pgids.count(),
    });

    const emitStateChanged = () => notify({ kind: "state_changed", state: currentState() });

    /** Ends what a run asked connected apps for, with its open questions; every run's without `runId`. */
    const endConnectionCalls = (runId?: string): void => {
      mainQuestions.end(runId);
      for (const [requestId, request] of Array.from(connectionRequests)) {
        if (runId !== undefined && request.runId !== runId) continue;
        connectionRequests.delete(requestId);
        request.leave.abort();
      }
      for (const id of runId === undefined ? Array.from(activeRuns.keys()) : [runId]) {
        connectionHandler?.runEnded(id);
      }
    };

    const completeRun = (runId: string) => {
      endConnectionCalls(runId);
      mainQuestions.forget(runId);
      overflowedRuns.delete(runId);
      if (activeRuns.delete(runId)) {
        emitStateChanged();
      }
    };

    const getActiveTracksForEpoch = (targetEpoch: number): ReadonlyArray<ActiveRunTrack> =>
      Array.from(activeRuns.values()).filter((track) => track.epoch === targetEpoch);

    const isRunActiveInEpoch = (runId: string, targetEpoch: number): boolean => {
      const track = activeRuns.get(runId);
      return track !== undefined && track.epoch === targetEpoch;
    };

    const resolveReadyWaiters = (ready: boolean) => {
      for (const resolve of readyWaiters) {
        resolve(ready);
      }
      readyWaiters.clear();
    };

    const setPhase = (next: RunnerSupervisorPhase) => {
      if (phase === next) {
        return;
      }
      phase = next;
      emitStateChanged();
      if (next === "ready") {
        resolveReadyWaiters(true);
      } else if (next === "circuit_open" || next === "shutting_down" || next === "stopped") {
        resolveReadyWaiters(false);
      }
    };

    const enqueueCommit = (work: () => Promise<void>): Promise<void> => {
      const task = commitChain.then(work).catch((error) => {
        logSupervisorError("commit_chain", error);
      });
      commitChain = task;
      return task;
    };

    const mainQuestions = makeRunnerMainQuestions({
      store,
      runPromise,
      enqueueCommit,
      notify,
      whyClosed: (scope, approval) =>
        connectionHandler?.whyClosed?.(scope, approval) ?? Effect.succeed(null),
    });

    const postToRunner = (payload: MainToRunnerMessage, targetEpoch = epoch): boolean => {
      if (currentProcess === undefined) {
        return false;
      }
      mainSeq += 1;
      const envelope: MainToRunnerEnvelope = {
        protocolVersion: studioRunnerProtocolVersion,
        epoch: targetEpoch,
        seq: mainSeq,
        payload,
      };
      try {
        currentProcess.send(envelope);
        return true;
      } catch {
        return false;
      }
    };

    const livenessProbes = makeProbeChannel<LivenessAnswer>(postToRunner);
    const capabilityProbes =
      makeProbeChannel<ReadonlyArray<RunnerProviderCapability>>(postToRunner);
    const titleProbes = makeProbeChannel<string | null>(postToRunner);
    // A cancel can arrive while a setup step still waits for the runner to start.
    const setupCancels = new Map<StudioProvider, number>();
    const setupProbes = makeProbeChannel<ProviderSetupResult>(postToRunner);
    /** Who opens the vendor's page, by the `sign_in` step still waiting for it. */
    const signInPageHandlers = new Map<string, (page: SignInPage) => void>();
    const signInCodeProbes = makeProbeChannel<string | null>(postToRunner);

    let isPausedByLimit: IsPausedByLimit | undefined;
    let limitToSave: LimitToSave | undefined;
    let sessionPolicyProvider:
      ((provider: StudioProvider) => ProviderSessionBindingPolicy) | undefined;
    let zekeToolHandler: ZekeToolCallHandler | undefined;
    let connectionHandler: ConnectionCallHandler | undefined;
    let localServerHandler: Parameters<
      NonNullable<RunnerSupervisorService["setLocalServerHandler"]>
    >[0];
    let documentOpHandler:
      | ((args: {
          readonly scope: StudioScope;
          readonly chatId: string;
          readonly runId: string;
          readonly request: unknown;
          readonly isActive?: () => boolean;
        }) => Effect.Effect<StudioDocumentOpResponse>)
      | undefined;

    const ackTracker = makeDurableAckTracker<ActiveRunTrack, CommittedRunEventDetail>({
      getCurrentEpoch: () => epoch,
      isStopped: isShuttingDownOrStopped,
      commit: (track, payload) =>
        runPromise(
          (payload["_tag"] === "RunTerminal" && payload.status === "completed"
            ? mainQuestions.beforeCompletion(track)
            : Effect.succeed(true)
          ).pipe(
            Effect.flatMap((isReady) =>
              isReady
                ? commitRunPayload(
                    store,
                    track,
                    payload,
                    sessionPolicyProvider,
                    isPausedByLimit,
                    limitToSave,
                  )
                : Effect.succeed({ outcome: "retryable_error" as const }),
            ),
          ),
        ),
      onCommitted: (track, payload, detail) => {
        if (payload["_tag"] === "RunTerminal") {
          completeRun(payload.runId);
        }
        notify({
          kind: "committed",
          scope: track.scope,
          chatId: track.chatId,
          runId: payload.runId,
          ...(detail !== undefined ? { detail } : {}),
        });
        if (payload["_tag"] === "ApprovalSettled") {
          void mainQuestions.afterSettled(track);
        }
      },
      onPermanentError: (track, payload) => {
        if (payload["_tag"] === "ApprovalRequested") {
          // Never leave an adapter awaiting an approval that permanently failed to persist.
          postToRunner(
            {
              _tag: "DecideApproval",
              runId: payload.runId,
              approvalId: payload.approvalId,
              decision: "denied",
              decisionNote: "Approval request could not be saved.",
            },
            track.epoch,
          );
          return;
        }
        if (payload["_tag"] === "RunTerminal") {
          if (payload.status === "completed") {
            // A non-terminal run (e.g. still `waiting_approval` or `queued`) rejected
            // `completed`: route it into explicit `interrupted` recovery instead of
            // releasing ownership while leaving SQLite stuck non-terminal.
            ackTracker.enqueueSyntheticTerminal(track.epoch, track, {
              _tag: "RunTerminal",
              runId: payload.runId,
              status: "interrupted",
              errorCode: "invalid_terminal_transition",
              errorMessage: "This task ended unexpectedly. Continue or retry when ready.",
              finishedAt: new Date().toISOString(),
            });
            void enqueueCommit(() => ackTracker.flush(track.epoch));
            return;
          }
          completeRun(payload.runId);
          notify({
            kind: "run_dropped",
            scope: track.scope,
            chatId: track.chatId,
            runId: payload.runId,
          });
        }
      },
      sendAck: (targetEpoch, ackedSeq) => {
        postToRunner({ _tag: "Ack", ackedSeq }, targetEpoch);
      },
      enqueueFlush: (flush) => {
        void enqueueCommit(flush);
      },
      onError: logSupervisorError,
      baseRetryDelayMillis: ackRetryBaseMillis,
      maxRetryDelayMillis: ackRetryMaxMillis,
    });

    const drainCommitChain = async (): Promise<void> => {
      let prev: Promise<void> | undefined;
      while (prev !== commitChain) {
        prev = commitChain;
        await prev;
      }
    };

    const drainCommitChainAndFlush = async (targetEpoch?: number): Promise<void> => {
      await drainCommitChain();
      await enqueueCommit(() => ackTracker.flush(targetEpoch));
    };

    const powerLifecycle = makeRunnerPowerLifecycle({
      store,
      runPromise,
      pgids,
      getEpoch: () => epoch,
      isShuttingDownOrStopped,
      getActiveTracksForEpoch,
      isRunActiveInEpoch,
      postToRunner,
      probeLiveness: (runIds) =>
        livenessProbes.send(
          livenessTimeoutMillis,
          { aliveRunIds: [], deadRunIds: runIds },
          (probeId) => ({ _tag: "ProbeLiveness", probeId, runIds }),
        ),
      drainLivenessWaiters: (deadRunIds) => livenessProbes.drain({ aliveRunIds: [], deadRunIds }),
      drainCommitChainAndFlush,
      enqueueCommit,
      enqueueSyntheticTerminal: (targetEpoch, track, payload) =>
        ackTracker.enqueueSyntheticTerminal(targetEpoch, track, payload),
      flushEpoch: (targetEpoch) => ackTracker.flush(targetEpoch),
      emitStateChanged,
    });

    /**
     * Answers something a run asks Main. The caller is always Main's own record of
     * the active run in this epoch, never what the request says about itself.
     */
    const answerRunCall = <Response>(call: {
      readonly messageEpoch: number;
      readonly runId: string;
      readonly tracker: InFlightRunCallTracker;
      readonly tag: RunnerToMainMessage["_tag"];
      readonly handle:
        ((caller: VerifiedRunCaller, track: ActiveRunTrack) => Effect.Effect<Response>) | undefined;
      /** The run stopped waiting, so the work is interrupted and nothing is answered. */
      readonly signal?: AbortSignal;
      readonly onSettled?: () => void;
      readonly reply: (response: Response) => MainToRunnerMessage;
      readonly refusals: Readonly<Record<"inactive" | "busy" | "failed", Response>>;
    }) => {
      const { messageEpoch, handle, refusals, signal } = call;
      const isLive = () => messageEpoch === epoch && !isShuttingDownOrStopped();
      const sendReply = (response: Response) => {
        if (isLive() && signal?.aborted !== true) {
          postToRunner(call.reply(response), messageEpoch);
        }
      };
      const track = activeRuns.get(call.runId);
      if (
        !isLive() ||
        track === undefined ||
        track.epoch !== messageEpoch ||
        handle === undefined
      ) {
        sendReply(refusals.inactive);
        call.onSettled?.();
        return;
      }
      const { scope, chatId, runId } = track;
      const isActive = () => isLive() && isRunActiveInEpoch(runId, messageEpoch);
      const accepted = call.tracker.tryTrack(runId, () =>
        runPromise(
          Effect.suspend(() => handle({ scope, chatId, runId, isActive }, track)),
          signal === undefined ? undefined : { signal },
        )
          .then(sendReply)
          .catch((err) => {
            if (signal?.aborted === true) return;
            logSupervisorError(call.tag, err);
            sendReply(refusals.failed);
          })
          .finally(() => call.onSettled?.()),
      );
      if (!accepted) {
        sendReply(refusals.busy);
        call.onSettled?.();
      }
    };

    /** {@link answerRunCall} for connected apps, which the agent can leave (`connection_tool_cancelled`). */
    const answerConnectionCall = <Response>(
      call: Omit<
        Parameters<typeof answerRunCall<Response>>[0],
        "handle" | "signal" | "onSettled"
      > & {
        readonly requestId: string;
        readonly handle: (
          handler: ConnectionCallHandler,
          caller: ConnectionCaller,
        ) => Effect.Effect<Response>;
      },
    ) => {
      const { requestId, runId } = call;
      // The first one is answered, and could no longer be cancelled.
      if (connectionRequests.has(requestId)) return;
      const handler = connectionHandler;
      const leave = new AbortController();
      const request = { runId, leave };
      connectionRequests.set(requestId, request);
      answerRunCall<Response>({
        ...call,
        signal: leave.signal,
        onSettled: () => {
          if (connectionRequests.get(requestId) === request) connectionRequests.delete(requestId);
        },
        handle:
          handler === undefined
            ? undefined
            : (caller, track) =>
                call.handle(handler, {
                  ...caller,
                  isReadOnly: track.isReadOnly,
                  ask: (question) => mainQuestions.ask(track, caller.isActive, question),
                  takeBack: (approvalId) => {
                    mainQuestions.answer(approvalId, "ended");
                  },
                }),
      });
    };

    const commitRunnerPayload = async (
      messageEpoch: number,
      seq: number,
      payload: RunnerToMainMessage,
    ) => {
      const ackControl = () => ackTracker.markControlProcessed(messageEpoch, seq, true);
      switch (payload["_tag"]) {
        case "Hello":
          return;
        case "Ready":
          if (messageEpoch !== epoch) {
            return;
          }
          if (!isShuttingDownOrStopped()) {
            crashBackoff.onReady();
            setPhase("ready");
          }
          ackControl();
          return;
        case "ChildRegistered":
          if (messageEpoch !== epoch) {
            return;
          }
          ackControl();
          return;
        case "ChildExited":
          pgids.remove(messageEpoch, payload.runId, payload.pgid);
          ackControl();
          return;
        case "LivenessReport":
          livenessProbes.resolve(payload.probeId, {
            aliveRunIds: payload.aliveRunIds,
            deadRunIds: payload.deadRunIds,
          });
          ackControl();
          return;
        case "CapabilitiesReport":
          capabilityProbes.resolve(payload.probeId, payload.capabilities);
          ackControl();
          return;
        case "TitleGenerated":
          titleProbes.resolve(payload.probeId, payload.title);
          ackControl();
          return;
        case "ProviderSignInReady":
          signInPageHandlers.get(payload.probeId)?.({
            url: payload.url,
            codeUrl: payload.codeUrl ?? null,
          });
          signInPageHandlers.delete(payload.probeId);
          ackControl();
          return;
        case "SignInCodeAnswered":
          signInCodeProbes.resolve(payload.probeId, payload.refusal);
          ackControl();
          return;
        case "ProviderSetupFinished":
          setupProbes.resolve(payload.probeId, {
            outcome: payload.outcome,
            message: payload.message,
          });
          ackControl();
          return;
        case "ShutdownComplete":
          shutdownResolver?.();
          shutdownResolver = undefined;
          return;
        case "document_op_request": {
          const handler = documentOpHandler;
          ackControl();
          answerRunCall<StudioDocumentOpResponse>({
            messageEpoch,
            runId: payload.runId,
            tracker: docOpTracker,
            tag: payload["_tag"],
            handle:
              handler === undefined
                ? undefined
                : (caller) => handler({ ...caller, request: payload.request }),
            reply: (response) => ({
              _tag: "document_op_response",
              requestId: payload.requestId,
              runId: payload.runId,
              response,
            }),
            refusals: {
              inactive: {
                ok: false,
                error: "not_found",
                message: "No active run or document handler is available for this request.",
              },
              busy: {
                ok: false,
                error: "limit_exceeded",
                message: "Too many concurrent document operations are already in flight.",
              },
              failed: {
                ok: false,
                error: "storage_error",
                message: "Document operation failed unexpectedly.",
              },
            },
          });
          return;
        }
        case "zeke_tool_request": {
          const handler = zekeToolHandler;
          ackControl();
          answerRunCall<ZekeToolResponse>({
            messageEpoch,
            runId: payload.runId,
            tracker: zekeToolTracker,
            tag: payload["_tag"],
            handle:
              handler === undefined
                ? undefined
                : (caller) =>
                    handler(
                      { ...caller, deadlineAt: payload.deadlineAt },
                      payload.tool,
                      payload.arguments,
                    ),
            reply: (response) => ({
              _tag: "zeke_tool_response",
              requestId: payload.requestId,
              runId: payload.runId,
              response,
            }),
            refusals: {
              inactive: {
                ok: false,
                error: "not_found",
                message: "This run is no longer active, so Zeke did not answer.",
              },
              busy: {
                ok: false,
                error: "limit_exceeded",
                message: "Too many tool calls are already in flight. Wait for one to finish.",
              },
              failed: {
                ok: false,
                error: "outcome_unknown",
                message:
                  "The tool call broke off part-way. Check whether it went through before you call it again.",
              },
            },
          });
          return;
        }
        case "connection_catalog_request":
          ackControl();
          answerConnectionCall<ConnectionCatalog>({
            messageEpoch,
            requestId: payload.requestId,
            runId: payload.runId,
            tracker: catalogTracker,
            tag: payload["_tag"],
            handle: (handler, caller) => handler.catalog(caller),
            reply: (catalog) => ({
              _tag: "connection_catalog_response",
              requestId: payload.requestId,
              runId: payload.runId,
              catalog,
            }),
            // Always answered, or the agent would wait for good.
            refusals: {
              inactive: noConnectionTools,
              busy: noConnectionTools,
              failed: noConnectionTools,
            },
          });
          return;
        case "connection_tool_request":
          ackControl();
          answerConnectionCall<ConnectionToolResponse>({
            messageEpoch,
            requestId: payload.requestId,
            runId: payload.runId,
            tracker: connectionTracker,
            tag: payload["_tag"],
            handle: (handler, caller) => handler.call(caller, payload.tool, payload.arguments),
            reply: (response) => ({
              _tag: "connection_tool_response",
              requestId: payload.requestId,
              runId: payload.runId,
              response,
            }),
            refusals: {
              inactive: {
                ok: false,
                error: "unavailable",
                message: "Connected apps can't be used right now. Nothing was done.",
              },
              busy: {
                ok: false,
                error: "limit_exceeded",
                message: "Too many calls to apps are open. Wait for one to finish.",
              },
              failed: {
                ok: false,
                error: "outcome_unknown",
                message:
                  "The call broke off part-way. Look in the app whether it went through before you call it again.",
              },
            },
          });
          return;
        case "connection_tool_cancelled": {
          ackControl();
          const request = connectionRequests.get(payload.requestId);
          if (request?.runId === payload.runId) {
            request.leave.abort();
          }
          return;
        }
        case "local_server_started":
        case "local_server_received":
        case "local_server_ended":
          ackControl();
          if (messageEpoch === epoch) {
            localServerHandler?.(payload);
          }
          return;
        case "RunnerError": {
          const candidate = payload.runId !== null ? activeRuns.get(payload.runId) : undefined;
          const track =
            candidate !== undefined && candidate.epoch === messageEpoch ? candidate : undefined;
          notify({
            kind: "runner_error",
            scope: track?.scope ?? null,
            chatId: track?.chatId ?? null,
            runId: payload.runId,
            code: payload.code,
            message: payload.message,
          });
          if (payload.runId !== null && track !== undefined) {
            if (payload.code === "runner_queue_overflow") {
              overflowedRuns.set(payload.runId, { code: payload.code, message: payload.message });
            }
            await ackTracker.commitRunEvent(messageEpoch, seq, track, {
              ...payload,
              runId: payload.runId,
            });
            return;
          }
          ackControl();
          return;
        }
        case "RunStarted":
        case "TextDelta":
        case "ActivityEvent":
        case "PlanUpdated":
        case "ApprovalRequested":
        case "ApprovalSettled":
        case "ProviderSessionBound":
        case "RunTerminal": {
          const candidate = activeRuns.get(payload.runId);
          const track =
            candidate !== undefined && candidate.epoch === messageEpoch ? candidate : undefined;
          let payloadToCommit = payload;
          if (payload["_tag"] === "RunTerminal" && payload.status === "completed") {
            const overflow = overflowedRuns.get(payload.runId);
            if (overflow !== undefined) {
              payloadToCommit = {
                ...payload,
                status: "failed",
                errorCode: payload.errorCode ?? overflow.code,
                errorMessage: payload.errorMessage ?? overflow.message,
              };
            }
          }
          if (track !== undefined && payloadToCommit["_tag"] === "RunTerminal") {
            endConnectionCalls(track.runId);
          }
          await ackTracker.commitRunEvent(messageEpoch, seq, track, payloadToCommit);
          return;
        }
        default: {
          const exhaustive: never = payload;
          void exhaustive;
          return;
        }
      }
    };

    const detachCurrentProcess = () => {
      unsubMessage?.();
      unsubMessage = undefined;
      unsubExit?.();
      unsubExit = undefined;
      currentProcess = undefined;
      currentRunnerPid = undefined;
    };

    const recoverDeadEpoch = async (deadEpoch: number) => {
      // Flush pre-crash writes with retry scheduling active so SQLITE_BUSY writes
      // from `deadEpoch` are retained and retried rather than discarded.
      await drainCommitChainAndFlush(deadEpoch);
      // Fence and drain all tracked in-flight document operations and tool calls from `deadEpoch`
      // (`epoch` was already incremented synchronously on crash) before killing
      // descendants or releasing interrupted runs in the scheduler.
      await drainRunCalls();
      await pgids.killForEpoch(deadEpoch);
      const interruptedRunIds: Array<string> = [];
      await enqueueCommit(async () => {
        const remainingTracks = getActiveTracksForEpoch(deadEpoch);
        if (remainingTracks.length === 0) {
          return;
        }
        const finishedAt = new Date().toISOString();
        for (const track of remainingTracks) {
          activeRuns.delete(track.runId);
          overflowedRuns.delete(track.runId);
          const enqueued = ackTracker.enqueueSyntheticTerminal(deadEpoch, track, {
            _tag: "RunTerminal",
            runId: track.runId,
            status: "interrupted",
            errorCode: "runner_crashed",
            errorMessage: "Studio stopped unexpectedly.",
            finishedAt,
          });
          if (enqueued) {
            interruptedRunIds.push(track.runId);
          }
        }
        emitStateChanged();
        await ackTracker.flush(deadEpoch);
      });
      notify({
        kind: "runner_crashed",
        epoch: deadEpoch,
        interruptedRunIds,
      });
    };

    const spawnNewEpoch = () => {
      if (isShuttingDownOrStopped() || phase === "circuit_open") {
        return;
      }
      crashBackoff.cancelPendingTimer();
      detachCurrentProcess();

      epoch += 1;
      ackTracker.resetEpoch();
      const myEpoch = epoch;
      setPhase("starting");

      let handle: RunnerProcessHandle;
      try {
        handle = options.spawnRunner();
      } catch (error) {
        logSupervisorError("spawn_runner", error);
        if (isShuttingDownOrStopped()) {
          return;
        }
        const nextPhase = crashBackoff.recordCrashAndSchedule(() => {
          if (phase === "restarting") {
            spawnNewEpoch();
          }
        });
        setPhase(nextPhase);
        return;
      }
      currentProcess = handle;

      unsubMessage = handle.onMessage((raw) => {
        if (myEpoch !== epoch) {
          return;
        }
        let envelope: RunnerToMainEnvelope;
        try {
          envelope = decodeRunnerEnvelope(raw);
        } catch (error) {
          logSupervisorError("decode_runner_envelope", error);
          return;
        }
        if (envelope.payload["_tag"] === "Hello") {
          if (currentRunnerPid !== undefined) {
            return;
          }
          if (!isShuttingDownOrStopped()) {
            currentRunnerPid = envelope.payload.runnerPid;
            postToRunner({ _tag: "Initialize", limits }, myEpoch);
          }
          return;
        }
        if (envelope.epoch !== myEpoch) {
          return;
        }
        if (envelope.payload["_tag"] === "RunTerminal") {
          forgetStopWaiters.get(envelope.payload.runId)?.();
        }
        if (envelope.payload["_tag"] === "ChildRegistered") {
          const recorded =
            currentRunnerPid !== undefined &&
            envelope.payload.pgid !== currentRunnerPid &&
            pgids.record(myEpoch, envelope.payload.runId, envelope.payload.pgid);
          if (recorded && !isShuttingDownOrStopped()) {
            postToRunner(
              {
                _tag: "ChildRegisteredAck",
                runId: envelope.payload.runId,
                pgid: envelope.payload.pgid,
              },
              myEpoch,
            );
          }
        }
        void enqueueCommit(() => commitRunnerPayload(myEpoch, envelope.seq, envelope.payload));
      });

      unsubExit = handle.onExit(() => {
        if (myEpoch !== epoch) {
          return;
        }
        detachCurrentProcess();
        const deadEpoch = myEpoch;
        // Advance epoch synchronously so NO new incoming messages from `deadEpoch` are accepted.
        epoch += 1;
        endConnectionCalls();
        ackTracker.resetEpoch();

        if (!isShuttingDownOrStopped()) {
          setPhase("restarting");
        }
        livenessProbes.drain({
          aliveRunIds: [],
          deadRunIds: getActiveTracksForEpoch(deadEpoch).map((t) => t.runId),
        });
        capabilityProbes.drain([]);
        titleProbes.drain(null);
        setupProbes.drain(setupInterrupted);
        signInCodeProbes.drain(signInCodeUnanswered);
        resolveAllForgetStopWaiters();
        localServerHandler?.({ _tag: "runner_gone" });
        shutdownResolver?.();
        shutdownResolver = undefined;

        if (isShuttingDownOrStopped()) {
          return;
        }

        recoveryInFlight = recoverDeadEpoch(deadEpoch)
          .catch((error) => {
            logSupervisorError("recover_dead_epoch", error);
          })
          .finally(() => {
            if (isShuttingDownOrStopped()) {
              return;
            }
            const nextPhase = crashBackoff.recordCrashAndSchedule(() => {
              if (phase === "restarting") {
                spawnNewEpoch();
              }
            });
            setPhase(nextPhase);
          });
      });
    };

    const waitUntilReadyEffect = (timeoutMillis = 5_000): Effect.Effect<boolean> =>
      Effect.callback<boolean>((resume) => {
        if (phase === "idle") {
          spawnNewEpoch();
        }
        if (phase === "ready") {
          resume(Effect.succeed(true));
          return Effect.void;
        }
        if (isShuttingDownOrStopped() || phase === "circuit_open") {
          resume(Effect.succeed(false));
          return Effect.void;
        }
        let settled = false;
        const onDone = (ok: boolean) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          readyWaiters.delete(onDone);
          resume(Effect.succeed(ok));
        };
        const timer = setTimeout(() => {
          onDone(false);
        }, timeoutMillis);
        readyWaiters.add(onDone);
        return Effect.sync(() => {
          settled = true;
          clearTimeout(timer);
          readyWaiters.delete(onDone);
        });
      });

    const shutdownPromise = (graceMillis = 2_000): Promise<void> => {
      if (shutdownInFlight !== undefined) {
        return shutdownInFlight;
      }
      if (phase === "stopped") {
        return Promise.resolve();
      }
      setPhase("shutting_down");
      endConnectionCalls();
      crashBackoff.cancelPendingTimer();

      shutdownInFlight = (async () => {
        const activeEpoch = epoch;
        if (currentProcess !== undefined) {
          const done = new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              shutdownResolver = undefined;
              resolve();
            }, graceMillis);
            shutdownResolver = () => {
              clearTimeout(timer);
              shutdownResolver = undefined;
              resolve();
            };
          });
          if (
            !postToRunner({ _tag: "Shutdown", reason: "app_shutdown", graceMillis }, activeEpoch)
          ) {
            shutdownResolver?.();
          }
          await done;
        }

        const proc = currentProcess;
        detachCurrentProcess();
        livenessProbes.drain({ aliveRunIds: [], deadRunIds: [] });
        capabilityProbes.drain([]);
        titleProbes.drain(null);
        setupProbes.drain(setupInterrupted);
        signInCodeProbes.drain(signInCodeUnanswered);
        resolveAllForgetStopWaiters();
        localServerHandler?.({ _tag: "runner_gone" });
        proc?.kill();

        await recoveryInFlight;
        await drainCommitChainAndFlush(undefined);
        await drainRunCalls();
        overflowedRuns.clear();
        ackTracker.clearAll();
        mainQuestions.forget();
        await pgids.killAll();

        const remaining = Array.from(activeRuns.values());
        if (remaining.length > 0) {
          activeRuns.clear();
          emitStateChanged();
        }
        await runPromise(
          finalizeTracksAsInterrupted({
            store,
            tracks: remaining,
            errorCode: "app_shutdown",
            errorMessage: "Zeke shut down.",
          }),
        );
        setPhase("stopped");
        shutdownInFlight = undefined;
      })();

      return shutdownInFlight;
    };

    yield* Effect.addFinalizer(() => Effect.promise(() => shutdownPromise(1_000)));

    const service: RunnerSupervisorService = {
      start: Effect.promise(async () => {
        await shutdownInFlight;
        if (phase === "idle" || phase === "stopped") {
          phase = "idle";
          spawnNewEpoch();
        }
      }),
      waitUntilReady: (timeoutMillis) => waitUntilReadyEffect(timeoutMillis),
      state: currentState,
      activeRunCount: () => activeRuns.size,
      processGroups: () => pgids.forEpoch(epoch),

      dispatchRun: (scope, payload) =>
        Effect.gen(function* () {
          if (
            activeRuns.has(payload.runId) ||
            ackTracker.hasAnyPendingForRun(payload.runId) ||
            powerLifecycle.isSuspended() ||
            isShuttingDownOrStopped() ||
            phase === "circuit_open"
          ) {
            return false;
          }
          const ready = yield* waitUntilReadyEffect();
          if (
            !ready ||
            activeRuns.has(payload.runId) ||
            ackTracker.hasAnyPendingForRun(payload.runId) ||
            powerLifecycle.isSuspended() ||
            phase !== "ready"
          ) {
            return false;
          }
          const targetEpoch = epoch;
          activeRuns.set(payload.runId, {
            scope,
            runId: payload.runId,
            chatId: payload.chatId,
            epoch: targetEpoch,
            isReadOnly: payload.readOnly === true,
          });
          emitStateChanged();
          if (!postToRunner({ _tag: "StartRun", ...payload }, targetEpoch)) {
            activeRuns.delete(payload.runId);
            emitStateChanged();
            return false;
          }
          return true;
        }),

      cancelRun: (runId, reason) =>
        Effect.promise(async () => {
          // First, so that no call that was just let through still leaves for its app.
          connectionHandler?.runEnded(runId);
          const track = activeRuns.get(runId);
          if (track !== undefined) {
            const transitioned = await runPromise(
              store
                .transitionRun(track.scope, { runId, to: "cancelling" })
                .pipe(Effect.orElseSucceed(() => undefined)),
            );
            if (transitioned !== undefined) {
              notify({
                kind: "committed",
                scope: track.scope,
                chatId: track.chatId,
                runId,
                detail: { kind: "run_updated", run: transitioned },
              });
            }
          }
          // After the run is on its way out, so that no question opens behind this.
          endConnectionCalls(runId);
          postToRunner({ _tag: "CancelRun", runId, reason });
        }),

      forgetRun: (runId, reason) =>
        Effect.promise(() => {
          // Coalesce concurrent forgetRun calls for the same runId so a second caller
          // (e.g. deleteChat, beforeSignOut, or duplicate disconnect) still awaits
          // stopWaiter + PGID reaping instead of returning early after completeRun.
          const existing = inFlightForgets.get(runId);
          if (existing !== undefined) {
            return existing;
          }
          const pending = (async () => {
            const track = activeRuns.get(runId);
            const targetEpoch = track?.epoch ?? epoch;
            const wasActiveInCurrentEpoch =
              track !== undefined && track.epoch === epoch && currentProcess !== undefined;
            completeRun(runId);
            ackTracker.dropRun(runId);

            let stopWaiter: Promise<void> | undefined;
            if (wasActiveInCurrentEpoch) {
              stopWaiter = new Promise<void>((resolve) => {
                const finish = () => {
                  clearTimeout(timer);
                  if (forgetStopWaiters.get(runId) === finish) {
                    forgetStopWaiters.delete(runId);
                  }
                  resolve();
                };
                const timer = setTimeout(finish, forgetStopTimeoutMillis);
                forgetStopWaiters.get(runId)?.();
                forgetStopWaiters.set(runId, finish);
              });
            }

            if (!postToRunner({ _tag: "CancelRun", runId, reason }, targetEpoch)) {
              forgetStopWaiters.get(runId)?.();
            }
            // Wait boundedly for runner stop confirmation (RunTerminal) AND reap any
            // tracked OS child PGIDs before returning so callers never trash workDir
            // or release a slot while child processes can still write.
            if (stopWaiter !== undefined) {
              await stopWaiter;
            }
            await pgids.killForRun(targetEpoch, runId);
            await docOpTracker.drainRun(runId);
            await zekeToolTracker.drainRun(runId);
            await connectionTracker.drainRun(runId);
            await catalogTracker.drainRun(runId);
            await drainCommitChain();
            ackTracker.dropRun(runId);
            await pgids.killForRun(targetEpoch, runId);
          })().finally(() => {
            if (inFlightForgets.get(runId) === pending) {
              inFlightForgets.delete(runId);
            }
          });
          inFlightForgets.set(runId, pending);
          return pending;
        }),

      decideApproval: (scope, input) =>
        Effect.gen(function* () {
          const existing = yield* store.getApproval(scope, input.approvalId);
          if (existing === undefined || existing.runId !== input.runId) {
            return yield* new StudioNotFoundError({ entity: "approval", id: input.approvalId });
          }
          const isForMain = connectionApprovalOf(existing.technicalDetails) !== null;
          const tooLate = new StudioInvalidTransitionError({
            entity: "approval",
            id: input.approvalId,
            from: existing.status,
            to: "decided",
            reason: "not_pending",
          });
          if (isForMain && !mainQuestions.isOpen(input.approvalId)) return yield* tooLate;
          const updated = yield* store.decideApproval(scope, {
            approvalId: input.approvalId,
            decision: input.decision,
            decisionNote: input.decisionNote ?? null,
          });
          const track = activeRuns.get(updated.runId);
          const answer = input.isLetGo === true ? "let_go" : input.decision;
          if (isForMain && !mainQuestions.answer(input.approvalId, answer)) {
            return yield* tooLate;
          }
          if (!isForMain && track !== undefined && track.epoch === epoch) {
            postToRunner({
              _tag: "DecideApproval",
              runId: updated.runId,
              approvalId: input.approvalId,
              decision: input.decision,
              decisionNote: input.decisionNote ?? null,
            });
          }
          notify({
            kind: "committed",
            scope,
            chatId: updated.chatId,
            runId: updated.runId,
            detail: { kind: "approval_updated", approval: updated },
          });
          return updated;
        }),

      probeCapabilities: (providers, timeoutMillis = 35_000) =>
        Effect.gen(function* () {
          const ready = yield* waitUntilReadyEffect(Math.min(timeoutMillis, 5_000));
          if (!ready) {
            return [];
          }
          return yield* capabilityProbes.sendEffect(timeoutMillis, [], (probeId) => ({
            _tag: "ProbeCapabilities",
            probeId,
            ...(providers !== undefined ? { providers } : {}),
          }));
        }),

      generateTitle: (input, timeoutMillis = studioTitleProbeTimeoutMillis) =>
        Effect.gen(function* () {
          if (isShuttingDownOrStopped()) {
            return null;
          }
          const ready = yield* waitUntilReadyEffect(Math.min(timeoutMillis, 5_000));
          if (!ready) {
            return null;
          }
          return yield* titleProbes.sendEffect(timeoutMillis, null, (probeId) => ({
            _tag: "GenerateTitle",
            probeId,
            provider: input.provider,
            model: input.model,
            prompt: input.prompt,
          }));
        }),

      runProviderSetup: (provider, step, { onSignInPage, update } = {}) =>
        Effect.gen(function* () {
          let stepId: string | null = null;
          const cancels = setupCancels.get(provider);
          if (isShuttingDownOrStopped() || !(yield* waitUntilReadyEffect(5_000))) {
            return setupInterrupted;
          }
          if (setupCancels.get(provider) !== cancels) {
            return { outcome: "cancelled" as const, message: null };
          }
          return yield* setupProbes
            .sendEffect(providerSetupTimeoutMillis, setupInterrupted, (probeId) => {
              stepId = probeId;
              if (onSignInPage !== undefined) {
                signInPageHandlers.set(probeId, onSignInPage);
              }
              return {
                _tag: "RunProviderSetup",
                probeId,
                provider,
                step,
                ...(update !== undefined ? { update } : {}),
              };
            })
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (stepId !== null) {
                    signInPageHandlers.delete(stepId);
                  }
                }),
              ),
            );
        }),

      submitSignInCode: (provider, code) =>
        signInCodeProbes.sendEffect(signInCodeTimeoutMillis, signInCodeUnanswered, (probeId) => ({
          _tag: "SubmitSignInCode",
          probeId,
          provider,
          code,
        })),

      cancelProviderSetup: (provider) =>
        Effect.sync(() => {
          setupCancels.set(provider, (setupCancels.get(provider) ?? 0) + 1);
          postToRunner({ _tag: "CancelProviderSetup", provider });
        }),

      retireSessions: (input) =>
        Effect.sync(() => {
          postToRunner({
            _tag: "RetireSessions",
            provider: input.provider,
            configDir: input.configDir,
            credentialGeneration: input.credentialGeneration,
          });
        }),

      setIsPausedByLimit: (isPaused, toSave) => {
        isPausedByLimit = isPaused;
        limitToSave = toSave;
      },
      setSessionPolicyProvider: (provider) => {
        sessionPolicyProvider = provider;
      },

      setDocumentOpHandler: (handler) => {
        documentOpHandler = handler;
      },

      setZekeToolHandler: (handler) => {
        zekeToolHandler = handler;
      },

      setConnectionHandler: (handler) => {
        connectionHandler = handler;
      },

      tellConnectionCatalogChanged: (accountId) => {
        for (const track of activeRuns.values()) {
          if (track.scope.accountId === accountId && track.epoch === epoch) {
            postToRunner({ _tag: "connection_catalog_changed", runId: track.runId }, epoch);
          }
        }
      },

      sendToLocalServers: (command) => phase === "ready" && postToRunner(command),

      setLocalServerHandler: (handler) => {
        localServerHandler = handler;
      },

      onSuspend: Effect.promise(() => powerLifecycle.onSuspend()),
      onResume: Effect.promise(() => powerLifecycle.onResume()),

      resetCircuitBreaker: Effect.sync(() => {
        if (phase === "circuit_open" || phase === "stopped" || phase === "idle") {
          crashBackoff.reset();
          phase = "idle";
          spawnNewEpoch();
        }
      }),

      shutdown: (graceMillis) => Effect.promise(() => shutdownPromise(graceMillis)),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    return service;
  });

export class RunnerSupervisor extends Context.Service<RunnerSupervisor, RunnerSupervisorService>()(
  "@zeke/desktop/RunnerSupervisor",
) {
  static readonly layer = (options: RunnerSupervisorOptions) =>
    Layer.effect(RunnerSupervisor, makeRunnerSupervisor(options));
}
