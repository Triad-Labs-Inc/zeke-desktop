import type { RunProviderLimit } from "@zeke/shared";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, describe, it } from "vitest";
import {
  codexLimitOf,
  makeClaudeLimitReader,
  makeCodexRateLimits,
  openCode2LimitOf,
  openCodeLimitOf,
} from "../src/runner/adapters/agentLimits.ts";
import {
  type ActiveTurnController,
  createCodexTurnRouter,
  type TurnTerminalResult,
} from "../src/runner/adapters/codexRouting.ts";
import { makeAntigravityAdapter } from "../src/runner/adapters/antigravityAdapter.ts";
import { findAntigravityTurnFailure } from "../src/runner/adapters/antigravityTurnOutcome.ts";
import {
  createOpenCodeStreamState,
  handleOpenCodeSseEvent,
} from "../src/runner/adapters/opencodeProtocol.ts";
import {
  createOpenCode2StreamState,
  handleOpenCode2SseEvent,
} from "../src/runner/adapters/opencodeV2Protocol.ts";
import {
  createPiEventHandlerState,
  handlePiRpcStreamEvent,
} from "../src/runner/adapters/piProtocol.ts";
import { limitFromText, readResetTime } from "../src/runner/adapters/providerLimit.ts";
import type { AdapterRunEmitter } from "../src/runner/HarnessAdapter.ts";
import {
  makeAntigravityRunInput,
  makeMockAcpServer,
  makeReadyAntigravityDeps,
} from "./studioAntigravityTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * The messages here have the shape and the words each agent's own source or
 * docs give them (Claude Agent SDK 0.3 and its error reference, Codex 0.180,
 * OpenCode 1.16 and 2.6, Pi 0.87, Antigravity 1.6).
 */

const now = new Date(2026, 11, 25, 13, 0, 0).getTime();
const minute = 60_000;
const at = (hour: number, minutes: number, day = 25, month = 11, year = 2026) =>
  new Date(year, month, day, hour, minutes).toISOString();
const seconds = (iso: string) => Date.parse(iso) / 1_000;
const inMillis = (millis: number) => new Date(now + millis).toISOString();

const silentEmitter: AdapterRunEmitter = {
  emitStarted: () => {},
  emitPromptHandedOver: () => {},
  emitTextDelta: () => {},
  emitActivity: () => {},
  emitPlan: () => {},
  requestApproval: async () => ({ decision: "denied", decisionNote: null }),
  emitApprovalSettled: () => {},
  emitProviderSessionBound: () => {},
  emitTerminal: () => {},
};

/** Close to `expected`, for what is counted from the real clock. */
const assertAbout = (limit: RunProviderLimit | null, millisFromNow: number) => {
  assert.isNotNull(limit?.resetsAt ?? null);
  assert.closeTo(Date.parse(limit?.resetsAt ?? ""), Date.now() + millisFromNow, 5_000);
};

describe("When a limit ends, from words", () => {
  it.each([
    ["resets 3:45pm", at(15, 45)],
    ["You've hit your weekly limit · resets Mon 12:00am", at(0, 0, 28)],
    ["resets 9am", at(9, 0, 26)],
    ["resets Jan 3, 9am", at(9, 0, 3, 0, 2027)],
    ["or try again at 3:40 PM.", at(15, 40)],
    ["Try again at Dec 27th, 2026 9:05 AM.", at(9, 5, 27)],
    ["Try again in ~12 min.", inMillis(12 * minute)],
    ["Please try again in 1m2.5s.", inMillis(62_500)],
    ["Your quota will reset after 2h3m4s.", inMillis(((2 * 60 + 3) * 60 + 4) * 1_000)],
    ["It will reset in 3 hours 20 minutes. To continue", inMillis(200 * minute)],
    ['"retryDelay":"34.5s"', inMillis(34_500)],
    ['"quotaResetTimeStamp":"2026-12-25T18:00:00Z"', "2026-12-25T18:00:00.000Z"],
    [`"resets_at":${seconds(at(18, 0))}`, at(18, 0)],
    [`Claude AI usage limit reached|${seconds(at(18, 0))}`, at(18, 0)],
    ["Server requested 3600s retry delay (max: 60s).", inMillis(60 * minute)],
    ["retry-after: 90", inMillis(90_000)],
  ])("%s", (text, expected) => {
    const read = readResetTime(text, now);
    assert.strictEqual(read === null ? null : new Date(read).toISOString(), expected);
  });

  const inZones = Date.parse("2026-12-25T13:00:00Z");
  it.each([
    ["You've hit your session limit · resets 5pm (America/New_York)", "2026-12-25T22:00:00.000Z"],
    ["resets 5pm (UTC)", "2026-12-25T17:00:00.000Z"],
    ["Try again at 5:00 PM UTC.", "2026-12-25T17:00:00.000Z"],
    ["Try again at 9:30 PM GMT+5:30", "2026-12-25T16:00:00.000Z"],
    // It is Friday evening there, and Monday begins hours before it does here.
    ["resets Mon 12:00am (Asia/Tokyo)", "2026-12-27T15:00:00.000Z"],
    // Their clocks have changed by then.
    ["resets Jul 3, 9am (America/New_York)", "2027-07-03T13:00:00.000Z"],
  ])("in the time zone it names: %s", (text, expected) => {
    const read = readResetTime(text, inZones);
    assert.strictEqual(read === null ? null : new Date(read).toISOString(), expected);
  });

  it.each(["resets 5pm (Mars/Base)", "Try again at 5:00 PM PST", "resets 5pm (IST)"])(
    "says nothing for a time zone nobody can tell: %s",
    (text) => assert.isNull(readResetTime(text, inZones)),
  );

  it("says nothing for words without a time, and keeps one that just passed in the past", () => {
    assert.isNull(readResetTime("You've hit your usage limit. Try again later.", now));
    const passed = readResetTime("resets 12:58pm", now);
    assert.strictEqual(passed, now - 2 * minute);
  });
});

describe("Limits told from everything else, from words", () => {
  it.each([
    "429 Too Many Requests",
    "exceeded retry limit, last status: 429 Too Many Requests",
    "Rate limit reached for gpt-5 on requests per min: Limit 500, Used 500. Please try again in 120ms.",
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}',
    "You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.",
    "Request rejected (429)",
    "Resource has been exhausted (e.g. check quota).",
    "5-hour usage limit reached",
    "Monthly limit reached, resets Jan 1",
    "RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details. Please retry in 34.5s.",
  ])("a limit: %s", (text) => assert.isNotNull(limitFromText(text, now)));

  it.each([
    "File size limit reached",
    "Upload limit reached: 20 MB",
    "Attachment count limit reached (429 files)",
    "Context window limit reached",
    "Maximum output tokens limit reached",
    "Token limit reached: 200000 of 200000",
    "Turn limit reached",
    "ENOSPC: Disk quota exceeded",
    "Recursion limit reached",
    "429 Rate limit reached: Request too large for gpt-5 on tokens per min: Limit 30000, Requested 50000",
    "529 overloaded",
    "503 Service Unavailable",
    "MODEL_CAPACITY_EXHAUSTED: no capacity available for this model, 429",
    "Server is temporarily limiting requests (not your usage limit)",
    "fetch failed: socket hang up",
    "timeout after 429 ms",
    "Credit balance is too low",
    "429 insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
    "429 You exceeded your current quota, please check your plan and billing details.",
    "You've hit your monthly spend limit · resets Jan 1, 12am",
    "Not logged in · Please run /login",
    "401 Unauthorized: rate limit information unavailable",
  ])("no limit: %s", (text) => assert.isNull(limitFromText(text, now)));
});

const rejected = (info: Record<string, unknown> = {}) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt: seconds(at(15, 40)),
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    overageDisabledReason: "out_of_credits",
    isUsingOverage: false,
    ...info,
  },
});
const notice = (error: string | undefined, text: string) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { role: "assistant", content: [{ type: "text", text }] },
  ...(error === undefined ? {} : { error }),
});
const limitAfter = (messages: ReadonlyArray<Record<string, unknown>>, result: string) => {
  const reader = makeClaudeLimitReader(() => now);
  for (const message of messages) reader.sees(message);
  return reader.limitOf(result);
};

const sessionLimit = "You've hit your session limit · resets 3:40pm";

describe("Claude Code", () => {
  it("takes the time from the event, and else from the notice", () => {
    const limit = { resetsAt: at(15, 40) };
    assert.deepStrictEqual(
      limitAfter([rejected(), notice("rate_limit", "You've hit your session limit")], "failed"),
      limit,
    );
    assert.deepStrictEqual(limitAfter([notice("rate_limit", sessionLimit)], sessionLimit), limit);
    assert.deepStrictEqual(
      limitAfter([notice("rate_limit", "API Error: Request rejected (429)")], "failed"),
      { resetsAt: null },
    );
  });

  it("names the family a weekly limit is about, and nobody for the account's", () => {
    const familyAfter = (rateLimitType: string) =>
      limitAfter([rejected({ rateLimitType }), notice("rate_limit", "Usage limit")], "failed")
        ?.model;
    assert.strictEqual(familyAfter("seven_day_opus"), "opus");
    assert.strictEqual(familyAfter("seven_day_sonnet"), "sonnet");
    for (const type of ["five_hour", "seven_day", "overage", "seven_day_something_new"]) {
      assert.isUndefined(familyAfter(type), type);
    }
    const words = "You've hit your Opus limit · resets 3:45pm";
    assert.strictEqual(limitAfter([notice("rate_limit", words)], words)?.model, "opus");
  });

  it("keeps the notice out of the agent's words, and nothing else", () => {
    const reader = makeClaudeLimitReader(() => now);
    assert.isFalse(reader.sees(notice(undefined, "Working on it")));
    assert.isFalse(reader.isStopped());
    assert.isTrue(reader.sees(notice("rate_limit", sessionLimit)));
    assert.isTrue(reader.isStopped());
    assert.strictEqual(reader.noticeText(), sessionLimit);
    assert.isFalse(reader.sees(notice(undefined, "It went on")));
    assert.isFalse(reader.isStopped());
    const offline = "API Error: Connection refused (ECONNREFUSED)";
    assert.isTrue(reader.sees(notice("server_error", offline)));
    assert.isTrue(reader.isStopped());
    assert.isNull(reader.limitOf(offline));
  });

  it("leaves overloads, sign-in and credit as they are", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["overloaded", "API Error: Repeated 529 Overloaded errors"],
      ["authentication_failed", "Not logged in · Please run /login"],
      ["billing_error", "Credit balance is too low"],
      ["rate_limit", "You've hit your monthly spend limit · resets Jan 1, 12am"],
      ["rate_limit", "API Error: Server is temporarily limiting requests (not your usage limit)"],
      ["server_error", "API Error: 500 Internal server error"],
    ];
    for (const [error, text] of cases) {
      assert.isNull(limitAfter([notice(error, text)], text), text);
    }
    const needsCredits = rejected({ errorCode: "credits_required" });
    assert.isNull(limitAfter([needsCredits, notice("rate_limit", "Usage limit")], "failed"));
    // A warning before the limit, and an ordinary failure after it.
    const warning = rejected({ status: "allowed_warning" });
    assert.isNull(limitAfter([warning, notice(undefined, "Hi")], "The process crashed."));
  });
});

describe("Claude Code once it went on", () => {
  const wentOn = notice(undefined, "Working on it");

  it("tells of a limit after an overload it got past", () => {
    const overload = notice("overloaded", "API Error: Repeated 529 Overloaded errors");
    for (const before of [[overload, wentOn], [overload]]) {
      assert.deepStrictEqual(limitAfter([...before, rejected()], "Usage limit reached"), {
        resetsAt: at(15, 40),
      });
    }
  });

  it("takes a later failure for no limit", () => {
    for (const before of [rejected(), notice("rate_limit", sessionLimit)]) {
      assert.isNull(limitAfter([before, wentOn], "The process crashed."));
    }
  });
});

const snapshot = (more: Record<string, unknown> = {}) => ({
  limitId: "codex",
  limitName: null,
  primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: seconds(at(15, 40)) },
  secondary: { usedPercent: 41, windowDurationMins: 10_080, resetsAt: seconds(at(9, 0, 30)) },
  credits: { hasCredits: false, unlimited: false, balance: "0" },
  spendControlReached: null,
  planType: "plus",
  rateLimitReachedType: "rate_limit_reached",
  ...more,
});
const codexError = (codexErrorInfo: unknown, message = "You’ve hit your usage limit.") => ({
  message,
  codexErrorInfo,
  additionalDetails: null,
});

describe("Codex", () => {
  it("ends the turn with the times the server sent just before", async () => {
    const router = createCodexTurnRouter();
    const cancelController = new AbortController();
    const ends: Array<TurnTerminalResult> = [];
    const controller: ActiveTurnController = {
      input: makeAntigravityRunInput({ workDir: makeTempDir("zeke-codex-limit-") }),
      threadId: "thread",
      cancelController,
      isUserCancelled: () => false,
      fileChangePathsByItemId: new Map(),
      streamedAgentMessageIds: new Set(),
      hasUnkeyedAgentDelta: false,
      turnId: undefined,
      settle: (result) => ends.push(result),
      settled: false,
    };
    (await router.beginTurnStart("thread", controller, cancelController.signal))?.();
    router.confirmTurnId("thread", controller, "turn");
    router.handleNotification({
      method: "account/rateLimits/updated",
      params: { rateLimits: snapshot() },
    });
    router.handleNotification({
      method: "turn/completed",
      params: {
        threadId: "thread",
        turn: { id: "turn", status: "failed", error: codexError("usageLimitExceeded") },
      },
    });
    assert.deepStrictEqual(ends, [
      {
        status: "failed",
        errorCode: "codex_turn_failed",
        errorMessage: "You’ve hit your usage limit.",
        limit: { resetsAt: at(15, 40) },
      },
    ]);
  });

  it("takes the end of the window that is used up", () => {
    const used = codexError("usageLimitExceeded");
    assert.strictEqual(codexLimitOf(used, snapshot(), "gpt-5.5", now)?.resetsAt, at(15, 40));
    const weekly = {
      usedPercent: 100,
      windowDurationMins: 10_080,
      resetsAt: seconds(at(9, 0, 30)),
    };
    assert.strictEqual(
      codexLimitOf(used, snapshot({ secondary: weekly }), "gpt-5.5", now)?.resetsAt,
      at(9, 0, 30),
    );
  });

  it("goes by what the server says of this very failure", () => {
    const clock = { now };
    const limits = makeCodexRateLimits(() => clock.now);
    const words = "You’ve hit your usage limit.";
    const limitOf = (model: string, text = words) =>
      codexLimitOf(
        codexError("usageLimitExceeded", text),
        limits.newestFor(model, text),
        model,
        now,
      );
    // Another thread's turn, on a model with a limit of its own.
    limits.sees(snapshot({ limitId: "codex_other", limitName: "GPT-5.5 Spark" }));
    assert.deepStrictEqual(limitOf("gpt-5.5"), { resetsAt: null });
    assert.strictEqual(limitOf("gpt-5.5-spark")?.model, "gpt-5.5-spark");
    // The account's holds for all of them, but one that is not used up explains nothing.
    limits.sees(snapshot());
    assert.deepStrictEqual(limitOf("gpt-5.5"), { resetsAt: at(15, 40) });
    limits.sees(snapshot({ primary: { usedPercent: 3, resetsAt: seconds(at(20, 0)) } }));
    assert.deepStrictEqual(limitOf("gpt-5.5"), { resetsAt: at(15, 40) });

    limits.sees(snapshot({ rateLimitReachedType: "workspace_member_credits_depleted" }));
    assert.isNull(limitOf("gpt-5.5"));
    clock.now += minute;
    assert.deepStrictEqual(limitOf("gpt-5.5"), { resetsAt: null }, "that was long ago");
  });

  it("tells one model's own limit from the account's", () => {
    const used = codexError("usageLimitExceeded");
    const own = snapshot({ limitId: "codex_other", limitName: "GPT-5.5 Spark" });
    assert.strictEqual(codexLimitOf(used, own, "gpt-5.5-spark", now)?.model, "gpt-5.5-spark");
    assert.isUndefined(codexLimitOf(used, snapshot(), "gpt-5.5-spark", now)?.model);
    const text =
      "You’ve hit your usage limit for GPT-5.5 Spark. Switch to another model now, or try again at 3:40 PM.";
    assert.deepStrictEqual(
      codexLimitOf(codexError("usageLimitExceeded", text), null, "gpt-5.5-spark", now),
      { resetsAt: at(15, 40), model: "gpt-5.5-spark" },
    );
  });

  it("takes the time from its words when no window says", () => {
    const text =
      "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:40 PM.";
    assert.strictEqual(
      codexLimitOf(codexError("usageLimitExceeded", text), null, "gpt-5.5", now)?.resetsAt,
      at(15, 40),
    );
    assert.deepStrictEqual(
      codexLimitOf(
        codexError(
          { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
          "exceeded retry limit, last status: 429 Too Many Requests",
        ),
        null,
        "gpt-5.5",
        now,
      ),
      { resetsAt: null },
    );
  });

  it("leaves overloads, sign-in and credit as they are", () => {
    assert.isNull(
      codexLimitOf(
        codexError("usageLimitExceeded", "Quota exceeded. Check your plan and billing details."),
        null,
        "gpt-5.5",
        now,
      ),
    );
    assert.isNull(
      codexLimitOf(
        codexError("usageLimitExceeded"),
        snapshot({ rateLimitReachedType: "workspace_member_credits_depleted" }),
        "gpt-5.5",
        now,
      ),
    );
    for (const info of [
      "serverOverloaded",
      "unauthorized",
      "apiKeySpendLimitExceeded",
      "sessionBudgetExceeded",
      { httpConnectionFailed: { httpStatusCode: 503 } },
    ]) {
      assert.isNull(
        codexLimitOf(codexError(info, "usage limit"), snapshot(), "gpt-5.5", now),
        JSON.stringify(info),
      );
    }
  });
});

const apiError = (data: Record<string, unknown>) => ({ name: "APIError", data });
const sendOpenCode = (type: string, properties: Record<string, unknown>) => {
  const state = createOpenCodeStreamState("ses");
  const answer = handleOpenCodeSseEvent(
    silentEmitter,
    { type, properties: { sessionID: "ses", ...properties } },
    state,
  );
  return { ...answer, state };
};

const retry = (status: Record<string, unknown>) =>
  sendOpenCode("session.status", { status: { type: "retry", attempt: 1, ...status } });

describe("OpenCode 1", () => {
  it("reads status and headers, for the provider that failed", () => {
    const { state, turnEnded } = sendOpenCode("session.error", {
      error: apiError({
        message: "Too Many Requests",
        statusCode: 429,
        isRetryable: true,
        responseHeaders: { "Retry-After": "120" },
      }),
    });
    assert.isTrue(turnEnded);
    assertAbout(state.turnLimit, 2 * minute);

    for (const data of [
      { message: "Payment Required", statusCode: 402 },
      { message: "Invalid API key: rate limit", statusCode: 401 },
      { message: "Overloaded", statusCode: 529 },
      { message: "Slow down", statusCode: 429, responseBody: '{"code":"insufficient_quota"}' },
    ]) {
      assert.isNull(openCodeLimitOf(apiError(data), now), data.message);
    }
  });

  it("ends a turn that would wait for hours, not one that waits for seconds", () => {
    const wait = Date.now() + 200 * minute;
    const go = retry({
      message: "5 hour usage limit reached. It will reset in 3 hours 20 minutes.",
      action: { reason: "account_rate_limit", provider: "opencode" },
      next: wait,
    });
    assert.isTrue(go.turnEnded);
    assertAbout(go.state.turnLimit, 200 * minute);
    assert.include(go.state.turnErrorMessage ?? "", "usage limit reached");

    // Google's words for its 429.
    const google = retry({
      message: "Resource has been exhausted (e.g. check quota).",
      next: wait,
    });
    assertAbout(google.state.turnLimit, 200 * minute);

    assert.isFalse(retry({ message: "Too Many Requests", next: Date.now() + 4_000 }).turnEnded);
    assert.isFalse(retry({ message: "Provider is overloaded", next: wait }).turnEnded);
    // It retries every 30 seconds for good when the provider names no time.
    const often = retry({ message: "Rate Limited", attempt: 7, next: Date.now() + 30_000 });
    assert.isTrue(often.turnEnded);
    assert.deepStrictEqual(often.state.turnLimit, { resetsAt: null });
  });
});

const sendOpenCode2 = (type: string, data: Record<string, unknown>) => {
  const state = createOpenCode2StreamState("ses");
  const answer = handleOpenCode2SseEvent(
    silentEmitter,
    { type, data: { sessionID: "ses", ...data } },
    state,
  );
  return { ...answer, state };
};

describe("OpenCode 2", () => {
  it("goes by the type of the error", () => {
    const { state } = sendOpenCode2("session.execution.failed", {
      error: { type: "provider.rate-limit", message: "Slow", status: 429, retryAfterMs: 90_000 },
    });
    assertAbout(state.turnLimit, 90_000);
    for (const type of ["provider.go-limit", "provider.free-limit", "provider.budget-limit"]) {
      assert.isNotNull(openCode2LimitOf({ type, message: "Limit reached" }), type);
    }
    for (const type of [
      "provider.quota",
      "provider.auth",
      "provider.go-access",
      "provider.internal",
      "provider.transport",
      "provider.chatgpt-workspace-limit",
    ]) {
      assert.isNull(openCode2LimitOf({ type, message: "usage limit 429" }), type);
    }
  });

  it("stops a turn it would keep waiting, and asks for the daemon's work to end", () => {
    const error = { type: "provider.rate-limit", message: "Slow down", status: 429 };
    const long = sendOpenCode2("session.retry.scheduled", {
      attempt: 2,
      at: Date.now() + 14 * minute,
      error,
    });
    assert.isTrue(long.turnEnded && long.needsAbort === true);
    assertAbout(long.state.turnLimit, 14 * minute);
    const short = sendOpenCode2("session.retry.scheduled", {
      attempt: 2,
      at: Date.now() + 4_000,
      error,
    });
    assert.isFalse(short.turnEnded);
    assert.isNull(short.state.turnLimit);
  });
});

describe("Pi", () => {
  it("reads the words of the failed answer", () => {
    const state = createPiEventHandlerState();
    handlePiRpcStreamEvent(
      silentEmitter,
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-5.5",
          stopReason: "error",
          content: [],
          errorMessage: "You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.",
        },
      },
      state,
    );
    assert.deepStrictEqual(limitFromText(state.turnErrorMessage ?? "", now), {
      resetsAt: inMillis(12 * minute),
    });
  });
});

/** A session record whose last step is an error, as `agy` keeps it. */
const failureOf = (payload: string | null, stopReason = "end_turn") => {
  const recordsDir = makeTempDir("zeke-agy-records-");
  mkdirSync(recordsDir, { recursive: true });
  const database = new DatabaseSync(path.join(recordsDir, "ses.db"));
  database.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
  if (payload !== null) {
    database.prepare("INSERT INTO steps VALUES (1, 17, ?)").run(new TextEncoder().encode(payload));
  }
  database.close();
  return findAntigravityTurnFailure({
    stopReason,
    hasUnansweredRequest: false,
    sessionId: "ses",
    lastStepBefore: 0,
    recordsDir,
  });
};

describe("Antigravity", () => {
  it("reads the end of a quota from the record", () => {
    const used = failureOf(
      "Error 429, Message: You have exhausted your capacity on this model. Your quota will reset after 2h0m0s., Status: RESOURCE_EXHAUSTED, Details: [reason:QUOTA_EXHAUSTED]\ngoroutine 1 [running]",
    );
    assert.strictEqual(used?.errorCode, "antigravity_usage_limit");
    assertAbout(used?.limit ?? null, 120 * minute);
    assert.deepStrictEqual(failureOf(null, "refusal")?.limit, { resetsAt: null });
  });

  it("keeps an error of its own out of the reply, and fails the turn with it", async () => {
    const offline = "There was a network issue connecting to the server, please try again.";
    /** What `agy` 1.6.4 sends for a turn; the last chunk is about step 9. */
    const run = async (chunks: ReadonlyArray<string>, lastStepType: number | null) => {
      const recordsDir = makeTempDir("zeke-agy-notice-");
      if (lastStepType !== null) {
        const database = new DatabaseSync(path.join(recordsDir, "acp-1.db"));
        database.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
        const payload = `${offline} agent executor error: dial tcp: connection refused`;
        database
          .prepare("INSERT INTO steps VALUES (9, ?, ?)")
          .run(lastStepType, new TextEncoder().encode(lastStepType === 17 ? payload : ""));
        database.close();
      }
      const deltas: Array<string> = [];
      const ends: Array<Parameters<AdapterRunEmitter["emitTerminal"]>[0]> = [];
      const adapter = makeAntigravityAdapter({
        discoveryDeps: makeReadyAntigravityDeps(),
        sessionRecordsDir: recordsDir,
        spawnAcp: async () =>
          makeMockAcpServer((message, send) => {
            const reply = (result: unknown) => send({ jsonrpc: "2.0", id: message.id, result });
            if (message.method === "session/new") {
              reply({ sessionId: "acp-1" });
            } else if (message.method === "session/prompt") {
              for (const text of chunks) {
                const update = {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text },
                  messageId: "step-9",
                };
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: "acp-1", update },
                });
              }
              reply({ stopReason: "end_turn" });
            } else if (message.id !== undefined) {
              reply({ protocolVersion: 1 });
            }
          }),
      });
      const input = makeAntigravityRunInput({ workDir: makeTempDir("zeke-agy-work-") });
      const handle = await adapter.startRun({
        ...input,
        emitter: {
          ...input.emitter,
          emitTextDelta: (delta) => deltas.push(delta),
          emitTerminal: (info) => ends.push(info),
        },
      });
      await handle.done;
      return { deltas, end: ends[0] };
    };

    const said = `\n⚠ ${offline}\n`;
    for (const record of [17, null]) {
      const { deltas, end } = await run([said], record);
      assert.deepStrictEqual(deltas, []);
      assert.strictEqual(end?.status, "failed");
      assert.include(end?.errorMessage ?? "", offline);
    }
    // The agent may write such a line itself, in a step that is no error.
    const own = await run(["Look:", said], 15);
    assert.strictEqual(own.deltas.join(""), `Look:${said}`);
    assert.strictEqual(own.end?.status, "completed");
    // Without a record, only words known to be `agy`'s own are taken for an error.
    const unconfirmed = await run(["\n⚠ Quota exceeded\n"], null);
    assert.deepStrictEqual(unconfirmed.deltas, ["\n⚠ Quota exceeded\n"]);
    assert.strictEqual(unconfirmed.end?.status, "completed");
  });

  it("says that credit ran out, also when a time comes with it, and waits for none", () => {
    for (const [message, details] of [
      ["Your prepaid credits are depleted. Please retry in 34.5s.", "[]"],
      ["You reached your monthly spending cap.", "[retryDelay:34s]"],
    ] as const) {
      const failure = failureOf(
        `Error 429, Message: ${message}, Status: RESOURCE_EXHAUSTED, Details: ${details}`,
      );
      assert.isUndefined(failure?.limit);
      assert.include(failure?.errorMessage ?? "", message);
    }
  });

  it("leaves a model without room, and a lost sign-in, as they are", () => {
    const busy = failureOf(
      "Error 429, Message: No capacity available for this model, Status: RESOURCE_EXHAUSTED, Details: [reason:MODEL_CAPACITY_EXHAUSTED]",
    );
    assert.strictEqual(busy?.errorCode, "antigravity_turn_failed");
    assert.isUndefined(busy?.limit);
    assert.isUndefined(failureOf("UNAUTHENTICATED (code 401): expired")?.limit);
  });
});
