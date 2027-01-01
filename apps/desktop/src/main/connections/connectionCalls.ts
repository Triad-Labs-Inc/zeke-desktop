import {
  canAllowForThread,
  canonicalJsonStringify,
  type ConnectionActivityOutcome,
  connectionLimits,
  ConnectionToolResponse,
  mayRetryConnectionCall,
  sameStudioScope,
  type StudioApproval,
  type StudioScope,
} from "@zeke/shared";
import { Deferred, Effect, Fiber, FiberSet, Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import {
  type ConnectionFailure,
  detailsOfFailure,
  failureOfRefusal,
} from "../../connectionActivity.ts";
import {
  connectionApprovalOf,
  connectionApprovalRecord,
  connectionLetGo,
} from "../../connectionApproval.ts";
import { safeErrorTag } from "../studio/runnerSupervisorControls.ts";
import type {
  ConnectionCaller,
  ConnectionCallHandler,
  RunnerSupervisorService,
} from "../studio/runnerSupervisorTypes.ts";
import {
  StudioInvalidTransitionError,
  type StudioStoreError,
  type StudioStoreService,
} from "../studio/store/StudioStore.ts";
import { callKeyOf } from "../studio/studioCallKey.ts";
import {
  allowanceOf,
  type CalledTool,
  type ConnectionChecks,
  type ConnectionChecksDeps,
  type ConnectionRefusal,
  isSameTool,
  makeConnectionChecks,
  refuse,
  runIsOver,
} from "./connectionChecks.ts";
import { failureOfAnswer } from "./connectionActivity.ts";
import type { ConnectionPorts, PortError, UpstreamAnswer } from "./connectionPorts.ts";
import { isStillOffered } from "./connectionTools.ts";
import { nextMoment } from "./keptTools.ts";

/**
 * Every call of an agent to a connected app: checked, asked about if need be, checked again and
 * then sent, once.
 *
 * A call is one piece of work however many requests wait for it. Agents send a call again when
 * they lose patience, and the same run, tool and arguments then join the call under way, or a
 * write would happen twice; one that has left already only if they may still make it. Before it has left for the app, the work ends when nobody waits any
 * more. After that it always runs to its end, as the app may do it in any case, and an answer
 * nobody was there for goes to the next one who asks the same. Once an answer was handed over,
 * the same call again is a new one, and is checked and asked about as such: an agent may well
 * want the same thing twice.
 */

export interface ConnectionCallsDeps
  extends Omit<ConnectionChecksDeps, "directory" | "store" | "upstream">, ConnectionPorts {
  readonly store: ConnectionChecksDeps["store"] & Pick<StudioStoreService, "onThreadLimitsChanged">;
  readonly supervisor: Pick<
    RunnerSupervisorService,
    "decideApproval" | "tellConnectionCatalogChanged"
  >;
  readonly callTimeoutMillis?: number;
}

export interface AllowForThreadInput {
  readonly runId: string;
  readonly approvalId: string;
}

export interface AllowedForThread {
  readonly approval: StudioApproval;
  /** `false` when only this call was let through, as the rest could not be saved. */
  readonly isAllowedForThread: boolean;
}

export interface ConnectionCalls extends ConnectionCallHandler {
  readonly checks: ConnectionChecks;
  /**
   * Something about an account's connections changed. Ends each question that a yes could no
   * longer let through, and has the agents at work ask for their tools again.
   */
  readonly changed: (accountId: string) => Effect.Effect<void>;
  /**
   * From this very step on, no call leaves that was checked before it: each is checked again. Part
   * of `changed`, and apart for a save that other work follows before `changed` can run.
   */
  readonly voidChecks: () => void;
  /** "Allow this for the thread": a yes to the open question, and to the same tool from now on. */
  readonly allowForThread: (
    scope: StudioScope,
    input: AllowForThreadInput,
  ) => Effect.Effect<AllowedForThread, StudioStoreError>;
  /**
   * The person just agreed that Full access covers their apps: lets the open questions go that
   * nobody would be asked now. May wait for the keychain, so never under Studio's scope lock.
   */
  readonly goAhead: (scope: StudioScope) => Effect.Effect<void>;
  /** Before the workspace's database closes: what is still under way ends as `unknown`. */
  readonly closeScope: (scope: StudioScope) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

const defaultCallTimeoutMillis = 5 * 60_000;
/** Shown in the question, and kept with it. */
const maxShownArgumentsBytes = 64 * 1024;
/** Kept for an agent that asks again after its answer got lost. */
const maxKeptAnswerBytes = 64 * 1024;
/** How often a call is checked again because something changed on its way to the app. */
const maxTimesHeldBack = 5;
/**
 * How often one is checked at all, with a fresh start after the person's yes. The check itself can
 * bring the next change, when the app has other tools each time it is asked.
 */
const maxChecks = 10;

const isArguments = (value: unknown): value is Readonly<Record<string, unknown>> => {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isResponse = Schema.is(ConnectionToolResponse);

const said = (text: string): ConnectionToolResponse => ({
  ok: true,
  content: [{ type: "text", text }],
  isError: false,
});

/** `undefined` for what JSON can't hold, which no agent can be sent. */
const bytesOf = (value: unknown): number | undefined => {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return undefined;
  }
};

/** `undefined` when they are nested too deeply to go through. */
const keyOf = (...call: Parameters<typeof callKeyOf>): string | undefined => {
  try {
    return callKeyOf(...call);
  } catch {
    return undefined;
  }
};

const lostAnswer = ({ app, tool }: CalledTool): ConnectionRefusal =>
  refuse(
    "outcome_unknown",
    mayRetryConnectionCall(tool.group)
      ? `${app.name} didn't answer. This only looks something up, so you can call it again.`
      : `${app.name} didn't answer, so this may or may not have happened. Look in ${app.name} whether it did before you try again, or it could happen twice. If you can't tell, ask the person.`,
  );

/** For the same call with another tool or sign-in, which the answer there is says nothing about. */
const earlierCall = ({ app, tool }: CalledTool, isUnderWay: boolean): ConnectionRefusal =>
  refuse(
    "outcome_unknown",
    `An identical call was sent before this tool, or the sign-in to ${app.name}, changed. ${
      mayRetryConnectionCall(tool.group)
        ? "This only looks something up, so you can call it again."
        : `It ${isUnderWay ? "is still under way and " : ""}may have happened. Look in ${app.name} whether it did before you repeat it, or it could happen twice. If you can't tell, ask the person.`
    }`,
  );

const responseTo = (answer: UpstreamAnswer, called: CalledTool): ConnectionToolResponse => {
  const { name } = called.app;
  if (answer.kind === "lost") return lostAnswer(called);
  if (answer.kind === "not_sent") {
    return answer.error === "signed_out"
      ? refuse("signed_out", `${name} is signed out. The person can sign in in Settings.`)
      : refuse("unavailable", `${name} can't be reached right now. Nothing was done.`);
  }
  const response = {
    ok: true,
    content: answer.content,
    ...(answer.structuredContent === undefined
      ? {}
      : { structuredContent: answer.structuredContent }),
    isError: answer.isError,
  };
  const bytes = bytesOf(response);
  // Never a failure: the call went through, and the agent would only make it again.
  if (bytes === undefined || !isResponse(response)) {
    return said(`${name} took the call, but Zeke can't read its answer. Don't repeat the call.`);
  }
  return bytes > connectionLimits.maxResultBytes
    ? said(`${name} took the call, but its answer is too long to pass on. Don't repeat the call.`)
    : response;
};

const summaryOf = ({ app, tool }: CalledTool): string =>
  tool.group === "read"
    ? `The agent wants to look something up in ${app.name}.`
    : tool.group === "write"
      ? `The agent wants to change something in ${app.name}.`
      : `The agent wants to delete something in ${app.name}.`;

interface OpenQuestion {
  readonly approvalId: string;
  readonly called: CalledTool;
}

interface OpenCall {
  readonly key: string;
  readonly caller: ConnectionCaller;
  readonly agentToolName: string;
  readonly done: Deferred.Deferred<ConnectionToolResponse>;
  fiber: Fiber.Fiber<void> | undefined;
  question: OpenQuestion | undefined;
  /** Why its question was taken back, when a change did that. */
  refusal: ConnectionRefusal | undefined;
  waiting: number;
  /** What left for the app, and so can't be taken back. */
  sent: CalledTool | undefined;
  isRunOver: boolean;
  answer: ConnectionToolResponse | undefined;
  /** Somebody had its answer, or was told that nobody knows it. The next one like it is a new call. */
  isDelivered: boolean;
}

/** An answer nobody was there for, and the tool it is from. */
interface MissedAnswer {
  readonly answer: ConnectionToolResponse;
  readonly called: CalledTool;
}

const notMade = refuse("unavailable", "Zeke couldn't make this call. Nothing was done.");
const toolChanged = refuse(
  "expired",
  "The tool, or the app's sign-in, changed since the person was asked. Nothing was done.",
);

/** What breaks for one call must not keep the others from being looked at. */
const logDefect = (each: Effect.Effect<void>) =>
  each.pipe(
    Effect.catchDefect((defect) =>
      Effect.logError(`A change to connected apps broke off: ${safeErrorTag(defect)}`),
    ),
  );

const nowIso = () => new Date().toISOString();

export const makeConnectionCalls = (deps: ConnectionCallsDeps) =>
  Effect.gen(function* () {
    const { directory, upstream, activity, supervisor } = deps;
    const serviceScope = yield* Effect.scope;
    const checks = makeConnectionChecks(deps);
    const callTimeoutMillis = deps.callTimeoutMillis ?? defaultCallTimeoutMillis;

    /** Whether it is known to be saved: one that took too long may be, too. */
    const saveActivity = (work: Effect.Effect<unknown, PortError>): Effect.Effect<boolean> =>
      checks.inTime(work).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning(`A connected app's activity was not saved: ${error["_tag"]}`).pipe(
            Effect.as(false),
          ),
        ),
      );

    /**
     * The ones that can be joined, also one that is finished while nobody has had its answer. A
     * call that is being given up is no longer here.
     */
    const openCalls = new Map<string, OpenCall>();
    /** Until each is finished and nobody waits for it. */
    const working = new Set<OpenCall>();
    /** Answers nobody was there for, by run and then by call. */
    const missed = new Map<string, Map<string, MissedAnswer>>();
    /** Goes up with every change, which shows a check that began before it. */
    let changes = 0;
    let isClosed = false;

    /** Whether to make the call again, as nobody had its answer, could do the same thing twice. */
    const isOwed = ({ answer, sent, isDelivered }: OpenCall) =>
      answer !== undefined &&
      sent !== undefined &&
      !isDelivered &&
      // A lookup whose answer got lost can simply be made again.
      (answer.ok || !mayRetryConnectionCall(sent.tool.group));

    const keepIfMissed = (call: OpenCall) => {
      const { answer, caller, key, sent } = call;
      if (answer === undefined || sent === undefined) return;
      if (!isOwed(call) || call.isRunOver || call.waiting > 0) return;
      const ofRun = missed.get(caller.runId) ?? new Map<string, MissedAnswer>();
      missed.set(caller.runId, ofRun);
      // The one that was to hand it over has nothing newer to say.
      if (ofRun.has(key)) return;
      ofRun.set(key, {
        called: sent,
        answer:
          (bytesOf(answer) ?? 0) <= maxKeptAnswerBytes
            ? answer
            : said(
                "This call went through when you made it before, and its answer was too long to keep. Don't repeat it just to see the answer.",
              ),
      });
    };

    const canBeJoined = (call: OpenCall) =>
      !call.isDelivered && (call.answer === undefined || (isOwed(call) && call.waiting > 0));

    const release = (call: OpenCall) => {
      if (openCalls.get(call.key) === call) openCalls.delete(call.key);
    };

    /** In one step with what ends the call, or with one less who waits: its answer is never lost between. */
    const settle = (call: OpenCall) => {
      keepIfMissed(call);
      if (!canBeJoined(call)) release(call);
      if (call.answer !== undefined && call.waiting === 0) working.delete(call);
    };

    const finish = (call: OpenCall, answer: ConnectionToolResponse) => {
      call.answer = answer;
      settle(call);
      Deferred.doneUnsafe(call.done, Effect.succeed(answer));
    };

    /** Checks a call once more, and again as long as something changes: an old look says nothing. */
    const recheck = (call: OpenCall) =>
      Effect.gen(function* () {
        const { question } = call;
        while (true) {
          const checkedAt = changes;
          const now = yield* checks.recheck(call.caller, call.agentToolName);
          if (checkedAt === changes || call.question !== question) return now;
        }
      });

    const work = (call: OpenCall, args: Readonly<Record<string, unknown>>): Effect.Effect<void> => {
      const { caller } = call;
      const { scope, runId, chatId } = caller;
      let activityId = randomUUID();
      let startedAt = nowIso();
      /** Its line in the activity; `maybe` when saving it began and nobody knows that it worked. */
      let line: "none" | "maybe" | "saved" = "none";
      let called: CalledTool | undefined;
      let asked: OpenQuestion | undefined;
      let isApproved = false;
      let timesHeldBack = 0;
      let checksLeft = maxChecks;
      let since = nextMoment();
      let failure: ConnectionFailure | null = null;

      /** An end that was broken off can be followed by another, which has no reason to give. */
      const detailsOf = (outcome: ConnectionActivityOutcome) =>
        detailsOfFailure(outcome === "failed" ? failure : null);

      const record = (outcome: ConnectionActivityOutcome, finishedAt: string | null) => {
        if (called === undefined) return Effect.void;
        const { app, tool, provider } = called;
        if (line === "none") line = "maybe";
        return saveActivity(
          activity.recordConnectionActivity(
            scope,
            {
              activityId,
              connectionId: app.connectionId,
              appName: app.name,
              toolName: tool.name,
              title: tool.title,
              group: tool.group,
              outcome,
              details: detailsOf(outcome),
              link: null,
              provider,
              chatId,
              runId,
              approvalId: asked?.approvalId ?? null,
              startedAt,
              finishedAt,
            },
            args,
          ),
        ).pipe(
          Effect.map((isSaved) => {
            if (isSaved) line = "saved";
          }),
        );
      };

      const end = (outcome: ConnectionActivityOutcome, answer: UpstreamAnswer | null = null) =>
        Effect.suspend((): Effect.Effect<unknown> => {
          const finishedAt = nowIso();
          if (answer !== null && outcome === "failed") failure = failureOfAnswer(answer);
          if (line === "none") return record(outcome, finishedAt);
          const finishLine = saveActivity(
            activity.finishConnectionActivity(
              scope,
              { activityId, outcome, finishedAt, details: detailsOf(outcome) },
              answer,
            ),
          );
          // Saving one that is there changes nothing. One known to be saved may be gone by now with
          // its connection, and must not come back.
          return line === "saved"
            ? finishLine
            : record(outcome, finishedAt).pipe(Effect.andThen(finishLine));
        });

      const ask = (about: CalledTool, needsFullAccessConsent: boolean) => {
        const { app, tool } = about;
        const approvalId = randomUUID();
        const canonical = canonicalJsonStringify(args);
        const argumentsBytes = Buffer.byteLength(canonical, "utf8");
        asked = { approvalId, called: about };
        call.question = asked;
        call.refusal = undefined;
        return caller
          .ask({
            approvalId,
            title: `${app.name}: ${tool.title}`.slice(0, 500),
            plainSummary: summaryOf(about),
            technicalDetails: connectionApprovalRecord({
              connection: {
                id: app.connectionId,
                appId: app.appId,
                name: app.name,
                accountLabel: app.accountLabel,
              },
              tool: {
                name: tool.name,
                title: tool.title,
                group: tool.group,
                fingerprint: tool.fingerprint,
              },
              argumentsHash: createHash("sha256").update(canonical).digest("hex"),
              arguments: argumentsBytes <= maxShownArgumentsBytes ? args : null,
              argumentsBytes,
              needsFullAccessConsent,
              canAllowForThread: canAllowForThread(tool.group),
            }),
          })
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                call.question = undefined;
              }),
            ),
          );
      };

      const isOver = () =>
        isClosed || call.isRunOver || !deps.isScopeOpen(scope) || !caller.isActive();

      const withoutAnswer = (): UpstreamAnswer =>
        call.sent === undefined ? { kind: "not_sent", error: "unavailable" } : { kind: "lost" };

      /** Looks once more in the very step in which the call leaves: nothing can take it back then. */
      const send = (about: CalledTool & { readonly projectId: string | null }, checkedAt: number) =>
        Effect.promise(async (signal): Promise<UpstreamAnswer | undefined> => {
          let isHeldBack = false;
          const mayLeave: Parameters<typeof upstream.callTool>[0]["mayLeave"] = (offered) => {
            const isSame =
              offered === undefined || (offered !== null && isStillOffered(offered, about.tool));
            // One that goes out again, as with a new token, may have nobody left who wants it, or a
            // newer one beside it.
            const isWanted = !call.isDelivered && (call.sent === undefined || call.waiting > 0);
            isHeldBack =
              signal.aborted || !isSame || checkedAt !== changes || isOver() || !isWanted;
            if (!isHeldBack) call.sent = about;
            return !isHeldBack;
          };
          if (checkedAt !== changes || isOver()) return undefined;
          try {
            const answer = await upstream.callTool(
              {
                accountId: scope.accountId,
                connectionId: about.app.connectionId,
                signInId: about.app.signInId,
                tool: about.tool.name,
                arguments: args,
                from: {
                  workspaceId: scope.workspaceId,
                  projectId: about.projectId,
                  runId,
                  // One that is has no call cleared.
                  isReadOnly: caller.isReadOnly,
                  isActive: caller.isActive,
                },
                mayLeave,
              },
              signal,
            );
            if (answer.kind !== "not_sent") return answer;
            call.sent = undefined;
            if (!isHeldBack || call.isDelivered || timesHeldBack === maxTimesHeldBack)
              return answer;
            timesHeldBack += 1;
            return undefined;
          } catch {
            return withoutAnswer();
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: callTimeoutMillis,
            orElse: () => Effect.sync(withoutAnswer),
          }),
        );

      const outcomeOf = (answer: UpstreamAnswer): ConnectionActivityOutcome => {
        if (answer.kind === "lost") return "unknown";
        if (answer.kind === "not_sent" || answer.isError) return "failed";
        return isApproved ? "approved" : "allowed";
      };

      const turnDown = (refusal: ConnectionRefusal) =>
        Effect.suspend(() => {
          failure = failureOfRefusal(refusal.error);
          return end(refusal.error === "not_allowed" ? "blocked" : "failed");
        }).pipe(Effect.as(refusal));

      const carryOut = Effect.gen(function* () {
        const kept = missed.get(runId)?.get(call.key);
        if (kept !== undefined) {
          const now = yield* recheck(call);
          if (now.kind === "refused") {
            called = now.called;
            return yield* turnDown(now.refusal);
          }
          // It stays until somebody is there for this.
          call.sent = kept.called;
          return isSameTool(now, kept.called) ? kept.answer : earlierCall(kept.called, false);
        }
        while (true) {
          if (isOver()) {
            yield* end("expired");
            return runIsOver;
          }
          const checkedAt = changes;
          checksLeft -= 1;
          const checked = yield* checks.check(caller, call.agentToolName, since);
          const isOld = checkedAt !== changes || checked.kind === "again";
          if (isOld && checksLeft > 0) continue;
          called = asked?.called ?? (checked.kind === "cleared" ? checked : checked.called);
          if (isOld) return yield* turnDown(notMade);
          if (checked.kind === "refused") return yield* turnDown(checked.refusal);
          const { app, tool, provider, decision } = checked;
          if (asked !== undefined && !isSameTool(checked, asked.called)) {
            yield* end("expired");
            return toolChanged;
          }
          if (decision.kind === "ask" && !isApproved) {
            if (line !== "none" || asked !== undefined) {
              // Nothing left yet, and the line can't take the next question's ID any more. One that
              // was let go needs its own: the next start takes a yes without a line for a call that
              // may have left.
              yield* end("expired");
              asked = undefined;
              line = "none";
              activityId = randomUUID();
              startedAt = nowIso();
            }
            // Saving that took a moment, in which a change finds no question here to take back.
            if (checkedAt !== changes) continue;
            const answer = yield* ask({ app, tool, provider }, decision.needsFullAccessConsent);
            if (answer === "approved" || answer === "let_go") {
              isApproved = answer === "approved";
              checksLeft = maxChecks;
              since = nextMoment();
              continue;
            }
            yield* end(answer === "denied" ? "declined" : "expired");
            if (answer === "denied") {
              return refuse(
                "declined",
                "The person said no. Nothing was done. Don't try it again unless they ask for it.",
              );
            }
            return (
              call.refusal ??
              refuse("expired", "The question closed without an answer. Nothing was done.")
            );
          }
          if (line === "none") yield* record(isApproved ? "approved" : "allowed", null);
          const answer = yield* send(checked, checkedAt);
          if (answer !== undefined) {
            yield* end(outcomeOf(answer), answer);
            return responseTo(answer, checked);
          }
          if (call.waiting === 0 || checksLeft <= 0) {
            yield* end("expired");
            return notMade;
          }
        }
      });

      const brokenOff = () => (call.sent !== undefined ? lostAnswer(call.sent) : notMade);

      return carryOut.pipe(
        Effect.catchDefect((defect) =>
          Effect.logError(`A connected app's call broke off: ${safeErrorTag(defect)}`).pipe(
            Effect.andThen(end(call.sent === undefined ? "failed" : "unknown")),
            Effect.andThen(Effect.sync(brokenOff)),
          ),
        ),
        Effect.onExit((exit) =>
          exit["_tag"] === "Success"
            ? Effect.sync(() => finish(call, exit.value))
            : Effect.suspend(() => {
                if (call.sent !== undefined) return end("unknown");
                return line !== "none" || asked !== undefined ? end("expired") : Effect.void;
              }).pipe(Effect.ensuring(Effect.sync(() => finish(call, brokenOff())))),
        ),
        Effect.asVoid,
      );
    };

    const giveUp = (call: OpenCall) =>
      Effect.suspend(() => {
        release(call);
        return call.fiber === undefined ? Effect.void : Fiber.interrupt(call.fiber);
      });

    /** One who waited goes without an answer. What nobody waits for ends, unless it has left. */
    const leave = (call: OpenCall) =>
      Effect.suspend(() => {
        call.waiting -= 1;
        if (call.waiting === 0 && call.answer === undefined && call.sent === undefined) {
          return giveUp(call);
        }
        settle(call);
        return Effect.void;
      });

    const deliver = (call: OpenCall) =>
      Effect.sync(() => {
        call.waiting -= 1;
        // One that was handed over before says nothing about what was kept since.
        if (!call.isDelivered && call.sent !== undefined) {
          missed.get(call.caller.runId)?.delete(call.key);
        }
        call.isDelivered = true;
        settle(call);
      });

    /** For an uninterruptible region, where nobody can leave without being counted. */
    const waitFor = (
      call: OpenCall,
      restore: <A>(effect: Effect.Effect<A>) => Effect.Effect<A>,
    ): Effect.Effect<ConnectionToolResponse> =>
      Effect.suspend(() => {
        call.waiting += 1;
        return restore(Deferred.await(call.done));
      }).pipe(Effect.onExit((exit) => (exit["_tag"] === "Success" ? deliver(call) : leave(call))));

    /** Never makes the call again: while nobody had the answer, that could do the same thing twice. */
    const joinSent = (
      joined: OpenCall,
      restore: <A>(effect: Effect.Effect<A>) => Effect.Effect<A>,
    ): Effect.Effect<ConnectionToolResponse> => {
      let isLetIn = false;
      // Counted from the start, or its answer would be kept for the next one as well.
      joined.waiting += 1;
      return restore(
        recheck(joined).pipe(
          Effect.flatMap((now) => {
            if (now.kind === "refused") return Effect.succeed(now.refusal);
            const { answer, sent } = joined;
            if (sent === undefined || isSameTool(now, sent)) {
              isLetIn = true;
              return Deferred.await(joined.done);
            }
            // A change that is still on its way goes on counting, or it could be made beside itself.
            isLetIn = answer !== undefined || mayRetryConnectionCall(sent.tool.group);
            return Effect.succeed(earlierCall(sent, answer === undefined));
          }),
        ),
      ).pipe(
        Effect.onExit((exit) =>
          exit["_tag"] === "Success" && isLetIn ? deliver(joined) : leave(joined),
        ),
      );
    };

    const call: ConnectionCallHandler["call"] = (caller, agentToolName, args) =>
      Effect.uninterruptibleMask((restore) => {
        if (isClosed || !caller.isActive()) return Effect.succeed(runIsOver);
        const bytes = isArguments(args) ? bytesOf(args) : undefined;
        if (!isArguments(args) || bytes === undefined) {
          return Effect.succeed(
            refuse("invalid_payload", "A tool's arguments must be an object. Nothing was done."),
          );
        }
        if (bytes > connectionLimits.maxArgumentsBytes) {
          return Effect.succeed(
            refuse("limit_exceeded", "These arguments are too long. Nothing was done."),
          );
        }
        const key = keyOf(caller.runId, agentToolName, args);
        if (key === undefined) {
          return Effect.succeed(
            refuse("invalid_payload", "These arguments are nested too deeply. Nothing was done."),
          );
        }
        const underWay = openCalls.get(key);
        if (underWay?.sent !== undefined) return joinSent(underWay, restore);
        if (underWay !== undefined) return waitFor(underWay, restore);
        const opened: OpenCall = {
          key,
          caller,
          agentToolName,
          done: Deferred.makeUnsafe(),
          fiber: undefined,
          question: undefined,
          refusal: undefined,
          waiting: 0,
          sent: undefined,
          isRunOver: false,
          answer: undefined,
          isDelivered: false,
        };
        openCalls.set(key, opened);
        working.add(opened);
        return Effect.forkIn(work(opened, args), serviceScope).pipe(
          Effect.flatMap((fiber) => {
            opened.fiber = fiber;
            return waitFor(opened, restore);
          }),
        );
      });

    const voidChecks = () => {
      changes += 1;
    };

    const changed = (accountId: string) =>
      Effect.suspend(() => {
        voidChecks();
        if (isClosed) return Effect.void;
        const lookAtQuestions = Effect.forEach(
          Array.from(working).filter(({ caller }) => caller.scope.accountId === accountId),
          (each) => {
            const { question, caller } = each;
            if (question === undefined) return Effect.void;
            return recheck(each).pipe(
              Effect.map((now) => {
                if (each.question !== question) return;
                if (now.kind === "cleared" && isSameTool(now, question.called)) return;
                each.refusal = now.kind === "refused" ? now.refusal : toolChanged;
                caller.takeBack(question.approvalId);
              }),
              logDefect,
            );
          },
          { discard: true, concurrency: "unbounded" },
        );
        return logDefect(
          Effect.sync(() => supervisor.tellConnectionCatalogChanged?.(accountId)),
        ).pipe(Effect.andThen(lookAtQuestions));
      });

    const allowForThread: ConnectionCalls["allowForThread"] = (scope, { runId, approvalId }) =>
      Effect.gen(function* () {
        const asking = Array.from(working).find(
          ({ caller, question }) =>
            question?.approvalId === approvalId &&
            caller.runId === runId &&
            sameStudioScope(caller.scope, scope),
        );
        const called = asking?.question?.called;
        const now = asking === undefined ? undefined : yield* recheck(asking);
        // What was allowed would outlive a refusal, so it must be right at this moment.
        if (
          asking === undefined ||
          called === undefined ||
          now?.kind !== "cleared" ||
          !isSameTool(now, called) ||
          !canAllowForThread(called.tool.group)
        ) {
          return yield* new StudioInvalidTransitionError({
            entity: "approval",
            id: approvalId,
            from: "pending",
            to: "decided",
            reason: "not_pending",
          });
        }
        // First, as one that came too late must allow nothing.
        const approval = yield* supervisor.decideApproval(scope, {
          runId,
          approvalId,
          decision: "approved",
        });
        const isAllowedForThread = yield* checks
          .inTime(
            directory.allowConnectionTool(scope, {
              chatId: asking.caller.chatId,
              connectionId: called.app.connectionId,
              toolName: called.tool.name,
              fingerprint: allowanceOf(called),
            }),
          )
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        return { approval, isAllowedForThread };
      }).pipe(Effect.uninterruptible);

    const goAhead: ConnectionCalls["goAhead"] = (scope) =>
      changed(scope.accountId).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach(
              Array.from(working).filter(({ caller }) => sameStudioScope(caller.scope, scope)),
              (each) =>
                Effect.gen(function* () {
                  const { question, caller } = each;
                  if (question === undefined) return;
                  const now = yield* recheck(each);
                  if (
                    now.kind !== "cleared" ||
                    now.decision.kind === "ask" ||
                    !isSameTool(now, question.called) ||
                    each.question !== question
                  ) {
                    return;
                  }
                  yield* supervisor.decideApproval(scope, {
                    runId: caller.runId,
                    approvalId: question.approvalId,
                    decision: "approved",
                    decisionNote: connectionLetGo,
                    isLetGo: true,
                  });
                }).pipe(Effect.ignore, logDefect),
              { discard: true, concurrency: "unbounded" },
            ),
          ),
        ),
      );

    const endAll = (isOne: (call: OpenCall) => boolean) =>
      Effect.suspend(() =>
        Effect.forEach(Array.from(working).filter(isOne), giveUp, {
          discard: true,
          concurrency: "unbounded",
        }),
      );

    yield* directory.changes(({ accountId }) => changed(accountId));
    const runFork = yield* FiberSet.makeRuntime<never, void, never>();
    yield* deps.store.onThreadLimitsChanged((scope) => {
      voidChecks();
      // Not within the save, which may hold Studio's scope lock: this can wait for the keychain.
      runFork(
        Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.suspend(() =>
              deps.isScopeOpen(scope) ? changed(scope.accountId) : Effect.void,
            ),
          ),
        ),
      );
    });

    const calls: ConnectionCalls = {
      checks,
      whyClosed: (scope, { approvalId, chatId, technicalDetails }) =>
        Effect.suspend(() => {
          const asked = connectionApprovalOf(technicalDetails);
          if (asked === null) return Effect.succeed(null);
          const isTakenBack = Array.from(working).some(
            ({ question, refusal }) => question?.approvalId === approvalId && refusal !== undefined,
          );
          // The question doesn't say for which sign-in it was, so a new one looks like no reason.
          return checks
            .whyClosed(scope, chatId, asked)
            .pipe(Effect.map((why) => (why === "stopped_waiting" && isTakenBack ? null : why)));
        }),
      catalog: (caller) =>
        Effect.suspend(() =>
          isClosed ? Effect.succeed({ tools: [], notice: null }) : checks.catalog(caller),
        ),
      call,
      runEnded: (runId) => {
        missed.delete(runId);
        for (const each of working) {
          if (each.caller.runId === runId) each.isRunOver = true;
        }
        upstream.runEnded?.(runId);
      },
      changed,
      allowForThread,
      goAhead,
      voidChecks,
      closeScope: (scope) => endAll(({ caller }) => sameStudioScope(caller.scope, scope)),
      close: Effect.suspend(() => {
        isClosed = true;
        return endAll(() => true);
      }),
    };
    return calls;
  });
