import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunProviderLimit } from "@zeke/shared";
import { needsPersonForProvider } from "../../studio/providerErrors.ts";
import { isRecord } from "./adapterUtils.ts";
import { providerLimit, readResetTime } from "./providerLimit.ts";

/**
 * `agy acp` answers `session/prompt` with a normal `end_turn` even when Google's
 * servers failed the turn or `agy` was shutting down. The only typed evidence of a
 * failed turn is the last step of `agy`'s own session record, so this reads that
 * one row, read-only. When the record is missing or unreadable the turn is taken
 * at its word: a format change in `agy` must never fail good runs.
 */

export interface AntigravityTurnFailure {
  readonly errorCode: string;
  readonly errorMessage: string;
  /** Missing when the failure is no limit, or one that waiting does not end. */
  readonly limit?: RunProviderLimit;
}

/** `CORTEX_STEP_TYPE_ERROR_MESSAGE` in `agy`'s session record. */
const errorStepType = 17;
/** The error text leads the step's payload; a stack trace follows it. */
const maxErrorPayloadBytes = 16_384;
const maxShownMessageLength = 300;

/** `agy` keeps its session records here whatever `ANTIGRAVITY_HOME` says. */
const defaultRecordsDir = (): string =>
  path.join(homedir(), ".gemini", "antigravity-cli", "conversations");

const readSessionRecord = <A>(
  recordsDir: string,
  sessionId: string,
  read: (database: DatabaseSync) => A,
): A | null => {
  if (!/^[\w-]+$/.test(sessionId)) {
    return null;
  }
  try {
    const file = path.join(recordsDir, `${sessionId}.db`);
    if (!lstatSync(file).isFile()) {
      return null;
    }
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      database.exec("PRAGMA busy_timeout = 100");
      return read(database);
    } finally {
      database.close();
    }
  } catch {
    return null;
  }
};

/** The last recorded step before a prompt, so an earlier turn's error is never blamed on this one. */
export const readLastAntigravityStep = (
  sessionId: string,
  recordsDir = defaultRecordsDir(),
): number =>
  readSessionRecord(recordsDir, sessionId, (database) => {
    const last = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
    return typeof last === "number" ? last : -1;
  }) ?? -1;

const readErrorStepText = (
  recordsDir: string,
  sessionId: string,
  afterStep: number,
): string | null =>
  readSessionRecord(recordsDir, sessionId, (database) => {
    const row = database
      .prepare(
        `SELECT step_type AS type, substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(maxErrorPayloadBytes, afterStep);
    if (row?.type !== errorStepType) {
      return null;
    }
    return row.payload instanceof Uint8Array ? new TextDecoder().decode(row.payload) : "";
  });

/** Whether a step is an error; `null` when the record does not say. */
const isErrorStep = (recordsDir: string, sessionId: string, index: number): boolean | null =>
  readSessionRecord(recordsDir, sessionId, (database) => {
    const type = database
      .prepare("SELECT step_type AS type FROM steps WHERE idx = ?")
      .get(index)?.type;
    return typeof type === "number" ? type === errorStepType : null;
  });

/** What `agy` 1.6 says when it gives up on the network. */
const knownNoticePattern = /^There was a network issue connecting to the server\b/;

/**
 * The words of an error `agy` puts into the conversation as if the agent said
 * them, with no network for example: a message of its own, `\n⚠ <text>\n`,
 * named after the error's step (`step-9`). `null` for everything else, also
 * when the record cannot confirm it and the words are none of `agy`'s own.
 */
export const readAntigravityNotice = (
  notification: { readonly method: string; readonly params?: unknown },
  sessionId: string,
  recordsDir = defaultRecordsDir(),
): string | null => {
  const params = isRecord(notification.params) ? notification.params : {};
  const update = isRecord(params.update) ? params.update : params;
  if (update.sessionUpdate !== "agent_message_chunk" || !isRecord(update.content)) {
    return null;
  }
  const { text } = update.content;
  const notice = typeof text === "string" ? /^\n⚠ ([\s\S]+)\n$/.exec(text)?.[1] : undefined;
  const step = typeof update.messageId === "string" ? /^step-(\d+)$/.exec(update.messageId) : null;
  if (notice === undefined || step === null) {
    return null;
  }
  const isError = isErrorStep(recordsDir, sessionId, Number(step[1]));
  return (isError ?? knownNoticePattern.test(notice)) ? notice : null;
};

/** Whether the agent went on, so an error before it did not end the turn. */
export const isAntigravityWork = (notification: { readonly params?: unknown }): boolean => {
  const params = isRecord(notification.params) ? notification.params : {};
  const { sessionUpdate } = isRecord(params.update) ? params.update : params;
  return sessionUpdate === "agent_message_chunk" || sessionUpdate === "tool_call";
};

const quotaFailure: AntigravityTurnFailure = {
  errorCode: "antigravity_usage_limit",
  errorMessage: "You've reached your Antigravity usage limit. Try again later.",
};

const describeErrorStep = (text: string, notice: string | null): AntigravityTurnFailure => {
  // `Error 503, Message: <text>, Status: UNAVAILABLE` or `UNAVAILABLE (code 503): <text>`.
  const long = /Error (\d{3}), Message: ([^\n]+?), Status: /.exec(text);
  const short = /(?<![A-Z_])[A-Z_]+ \(code (\d{3})\): (\P{Cc}+)/u.exec(text);
  const status = long?.[1] ?? short?.[1];
  const message = (long?.[2] ?? short?.[2] ?? notice ?? "").trim().slice(0, maxShownMessageLength);
  // Google also answers 429 when the model has no room for anyone, which is no limit of the account.
  const isOverloaded = /MODEL_CAPACITY_EXHAUSTED/.test(text);
  const isQuota = status === "429" || /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED/.test(text);
  // Missing credit has the same code, also with a time given: that is told as it is.
  if (isQuota && !isOverloaded && !needsPersonForProvider(message)) {
    return { ...quotaFailure, limit: providerLimit(readResetTime(text)) };
  }
  if (status === "401" || /\bUNAUTHENTICATED\b/.test(text)) {
    return {
      errorCode: "provider_signed_out",
      errorMessage: "Your Antigravity sign-in expired. Sign in again.",
    };
  }
  return {
    errorCode: "antigravity_turn_failed",
    errorMessage:
      message.length > 0
        ? `Antigravity stopped because of an error: ${message}`
        : "Antigravity stopped because of an error. Try again.",
  };
};

/** Why a turn that `agy` reports as ended did not really finish, or `null` when it did. */
export const findAntigravityTurnFailure = (turn: {
  readonly stopReason: string;
  /** `agy` ended the turn while still waiting for an answer it had asked for. */
  readonly hasUnansweredRequest: boolean;
  readonly sessionId: string;
  readonly lastStepBefore: number;
  /** The last thing `agy` sent, when it was an error of its own (`readAntigravityNotice`). */
  readonly notice?: string | null;
  readonly recordsDir?: string;
}): AntigravityTurnFailure | null => {
  const notice = turn.notice ?? null;
  const errorText = readErrorStepText(
    turn.recordsDir ?? defaultRecordsDir(),
    turn.sessionId,
    turn.lastStepBefore,
  );
  if (errorText !== null || notice !== null) {
    return describeErrorStep(errorText ?? notice ?? "", notice);
  }
  // `agy` sends `refusal` only when the account's quota ran out.
  if (turn.stopReason === "refusal") {
    return { ...quotaFailure, limit: providerLimit(null) };
  }
  if (turn.stopReason === "max_tokens" || turn.stopReason === "max_turn_requests") {
    return {
      errorCode: "antigravity_turn_limit",
      errorMessage:
        "Antigravity reached its limit for one turn before finishing. Send a message to continue.",
    };
  }
  if (turn.hasUnansweredRequest) {
    return {
      errorCode: "antigravity_turn_failed",
      errorMessage: "Antigravity stopped before this task was finished. Try again.",
    };
  }
  return null;
};
