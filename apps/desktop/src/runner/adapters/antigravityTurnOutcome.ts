import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

const quotaFailure: AntigravityTurnFailure = {
  errorCode: "antigravity_usage_limit",
  errorMessage: "You've reached your Antigravity usage limit. Try again later.",
};

const describeErrorStep = (text: string): AntigravityTurnFailure => {
  // `Error 503, Message: <text>, Status: UNAVAILABLE` or `UNAVAILABLE (code 503): <text>`.
  const long = /Error (\d{3}), Message: ([^\n]+?), Status: /.exec(text);
  const short = /(?<![A-Z_])[A-Z_]+ \(code (\d{3})\): (\P{Cc}+)/u.exec(text);
  const status = long?.[1] ?? short?.[1];
  const message = (long?.[2] ?? short?.[2] ?? "").trim().slice(0, maxShownMessageLength);
  if (status === "429" || /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED/.test(text)) {
    return quotaFailure;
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
  readonly recordsDir?: string;
}): AntigravityTurnFailure | null => {
  const errorText = readErrorStepText(
    turn.recordsDir ?? defaultRecordsDir(),
    turn.sessionId,
    turn.lastStepBefore,
  );
  if (errorText !== null) {
    return describeErrorStep(errorText);
  }
  // `agy` sends `refusal` only when the account's quota ran out.
  if (turn.stopReason === "refusal") {
    return quotaFailure;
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
