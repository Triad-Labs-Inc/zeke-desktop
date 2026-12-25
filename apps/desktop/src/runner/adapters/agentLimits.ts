import type { RunProviderLimit } from "@zeke/shared";
import { needsPersonForProvider } from "../../studio/providerErrors.ts";
import { isRecord } from "./adapterUtils.ts";
import {
  epochSecondsOf,
  isOverloadText,
  limitFromText,
  providerLimit,
  readResetTime,
  readRetryAfterHeaders,
} from "./providerLimit.ts";

/**
 * How each agent says that its account hit a usage or rate limit:
 * - Claude Code: `rate_limit_event` (with `resetsAt`) and an `assistant` notice whose `error`
 *   is `rate_limit`. Other failures come as such a notice too, with another `error`.
 * - Codex: `codexErrorInfo` of the failed turn, and the `account/rateLimits/updated` it sends
 *   just before with the end of each window. It uses `usageLimitExceeded` for missing credit too.
 * - OpenCode 1: the provider's HTTP status and headers. It never gives up on a limit by itself:
 *   it retries inside the turn, and says when next in `session.status`.
 * - OpenCode 2: a typed error with `retryAfterMs`. It gives up, but may wait 15 minutes first.
 * - Pi and Antigravity: only text (`providerLimit.ts`).
 *
 * Claude Code and Antigravity also send errors of their own, no network included, as if the agent
 * had said them. Those must stay out of the reply: any word of an agent's shows a limit is over.
 */

const nonEmpty = (value: unknown): string => (typeof value === "string" ? value : "");

// --- Claude Code ---

/** The weekly limits of one model family; every other type is the whole account's. */
const claudeFamilyTypes: Readonly<Record<string, string>> = {
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
};

const claudeFamilyOf = (rejected: Record<string, unknown> | null, said: string): string | null =>
  rejected === null
    ? (/hit your (opus|sonnet) limit/i.exec(said)?.[1]?.toLowerCase() ?? null)
    : (claudeFamilyTypes[nonEmpty(rejected.rateLimitType)] ?? null);

export interface ClaudeLimitReader {
  /**
   * Reads a message; `true` for a notice of Claude Code's own, such as a limit
   * or no connection, which it sends as an answer but the agent never said.
   */
  readonly sees: (message: Record<string, unknown>) => boolean;
  /** Whether the last thing said was such a notice, whatever the turn's own result claims. */
  readonly isStopped: () => boolean;
  /** The limit a turn that failed with `text` ended on, if one. */
  readonly limitOf: (text: string) => RunProviderLimit | null;
  readonly noticeText: () => string;
}

export const makeClaudeLimitReader = (now: () => number = Date.now): ClaudeLimitReader => {
  let lastError: string | null = null;
  let notice = "";
  let rejected: Record<string, unknown> | null = null;
  return {
    sees: (message) => {
      if (message.type === "rate_limit_event" && isRecord(message.rate_limit_info)) {
        const info = message.rate_limit_info;
        rejected = info.status === "rejected" && info.isUsingOverage !== true ? info : null;
        if (rejected !== null) {
          // An error from before it says nothing about why the turn ends now.
          notice = "";
          if (lastError !== null) lastError = "rate_limit";
        }
        return false;
      }
      if (message.type !== "assistant" || nonEmpty(message.parent_tool_use_id) !== "") {
        return false;
      }
      lastError = nonEmpty(message.error) || null;
      if (lastError === null) {
        // The agent went on, so whatever stood in its way is over.
        notice = "";
        rejected = null;
        return false;
      }
      const content = isRecord(message.message) ? message.message.content : undefined;
      notice = Array.isArray(content)
        ? content.map((block) => (isRecord(block) ? nonEmpty(block.text) : "")).join("")
        : "";
      return true;
    },
    isStopped: () => lastError !== null,
    limitOf: (text) => {
      const said = `${notice}\n${text}`;
      if (lastError !== null && lastError !== "rate_limit") return null;
      if (lastError === null && rejected === null) return limitFromText(text, now());
      if (
        rejected?.errorCode === "credits_required" ||
        needsPersonForProvider(said) ||
        isOverloadText(said)
      ) {
        return null;
      }
      return providerLimit(
        epochSecondsOf(rejected?.resetsAt) ?? readResetTime(said, now()),
        claudeFamilyOf(rejected, said),
      );
    },
    noticeText: () => notice.trim() || "Claude Code stopped because of an error.",
  };
};

// --- Codex ---

const codexCreditTypes = new Set([
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached",
]);

const codexModelLimitPattern = /usage limit for .+ switch to another model/i;
/** "GPT-5.5 Spark" as the model's ID has it. */
const codexModelIdOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9.]+/g, "-");

/** The name of a limit of one model's own; `null` for the account's, which is `codex`. */
const codexModelLimitName = (rateLimits: Record<string, unknown>): string | null => {
  const name = nonEmpty(rateLimits.limitName).trim().toLowerCase();
  const id = nonEmpty(rateLimits.limitId).trim().toLowerCase();
  const isAccounts = id === "codex" || name === "codex" || name === "gpt-reserve";
  return isAccounts || (name === "" && id === "") ? null : name;
};
const isCodexModelLimit = (rateLimits: Record<string, unknown> | null, text: string): boolean =>
  (rateLimits !== null && codexModelLimitName(rateLimits) !== null) ||
  codexModelLimitPattern.test(text);

/** Codex sends it just before the turn fails. What came long before may not hold any more. */
const codexSnapshotMillis = 10_000;

export interface CodexRateLimits {
  /** Keeps a snapshot (`account/rateLimits/updated`), which names no thread. */
  readonly sees: (rateLimits: unknown) => void;
  /**
   * The newest one that says why a turn on `model` fails now with `text`: all threads of a server
   * share its account, but one may be about the limit of another model.
   */
  readonly newestFor: (model: string, text: string) => Record<string, unknown> | null;
}

export const makeCodexRateLimits = (now: () => number = Date.now): CodexRateLimits => {
  let seen: ReadonlyArray<{ readonly at: number; readonly rateLimits: Record<string, unknown> }> =
    [];
  const recent = () => seen.filter(({ at }) => now() - at <= codexSnapshotMillis);
  return {
    sees: (rateLimits) => {
      if (isRecord(rateLimits)) seen = [{ at: now(), rateLimits }, ...recent()];
    },
    newestFor: (model, text) => {
      const isModels = codexModelLimitPattern.test(text);
      const own = recent().filter(({ rateLimits }) => {
        const name = codexModelLimitName(rateLimits);
        if (name === null) return !isModels;
        // Without a name nobody can tell which model it is about.
        return (
          name !== "" &&
          (codexModelIdOf(name) === codexModelIdOf(model) || text.toLowerCase().includes(name))
        );
      });
      const isUsedUp = ({ rateLimits }: (typeof own)[number]): boolean =>
        codexUsedUpWindows(rateLimits).length > 0;
      return (own.find(isUsedUp) ?? own[0])?.rateLimits ?? null;
    },
  };
};

/** When each window that is used up ends. */
const codexUsedUpWindows = (rateLimits: Record<string, unknown> | null): ReadonlyArray<number> =>
  [rateLimits?.primary, rateLimits?.secondary].flatMap((window) =>
    isRecord(window) && typeof window.usedPercent === "number" && window.usedPercent >= 100
      ? (epochSecondsOf(window.resetsAt) ?? [])
      : [],
  );

/** `rateLimits` is what the server sent about this failure (`makeCodexRateLimits`). */
export const codexLimitOf = (
  error: Record<string, unknown> | undefined,
  rateLimits: Record<string, unknown> | null,
  model: string,
  now = Date.now(),
): RunProviderLimit | null => {
  const text = nonEmpty(error?.message);
  const info = error?.codexErrorInfo;
  if (info === "usageLimitExceeded") {
    const needsPerson =
      codexCreditTypes.has(nonEmpty(rateLimits?.rateLimitReachedType)) ||
      rateLimits?.spendControlReached === true ||
      needsPersonForProvider(text) ||
      /check your plan|with your ChatGPT plan/i.test(text);
    if (needsPerson) return null;
    const usedUp = codexUsedUpWindows(rateLimits);
    return providerLimit(
      usedUp.length > 0 ? Math.max(...usedUp) : readResetTime(text, now),
      isCodexModelLimit(rateLimits, text) ? model : null,
    );
  }
  if (info === "rateLimitExceeded") {
    return needsPersonForProvider(text) ? null : providerLimit(readResetTime(text, now));
  }
  const status = isRecord(info)
    ? Object.values(info).find((entry) => isRecord(entry) && "httpStatusCode" in entry)
    : undefined;
  if (isRecord(status) && typeof status.httpStatusCode === "number") {
    return status.httpStatusCode === 429 && !needsPersonForProvider(text)
      ? providerLimit(readResetTime(text, now))
      : null;
  }
  // Every other named reason is not a limit; without a name (before 0.100) there are only words.
  return info === undefined || info === null || info === "other" ? limitFromText(text, now) : null;
};

// --- OpenCode ---

/** Let OpenCode wait this long by itself; more would keep the turn, and its slot, for nothing. */
const maxOwnWaitMillis = 60_000;
/** About a minute and a half of its own growing pauses. */
const maxOwnTries = 6;

/** `error` is what `session.error` or an assistant message of OpenCode 1 carries. */
export const openCodeLimitOf = (error: unknown, now = Date.now()): RunProviderLimit | null => {
  const data = isRecord(error) && isRecord(error.data) ? error.data : null;
  const text = nonEmpty(data?.message) || (isRecord(error) ? nonEmpty(error.message) : "");
  const said = `${text}\n${nonEmpty(data?.responseBody)}`;
  const status = data?.statusCode;
  if (typeof status !== "number") return limitFromText(said, now);
  return status !== 429 || needsPersonForProvider(said) || isOverloadText(text)
    ? null
    : providerLimit(readRetryAfterHeaders(data?.responseHeaders, now) ?? readResetTime(said, now));
};

/** The limit OpenCode 1 waits for inside the turn (`session.status`), once it is not worth waiting for. */
export const openCodeRetryLimitOf = (
  status: Record<string, unknown>,
  now = Date.now(),
): { readonly limit: RunProviderLimit; readonly message: string } | null => {
  const next = typeof status.next === "number" ? status.next : null;
  const attempt = typeof status.attempt === "number" ? status.attempt : 0;
  const isLongWait = next !== null && next - now > maxOwnWaitMillis;
  if (!isLongWait && attempt <= maxOwnTries) return null;
  const message = nonEmpty(status.message).trim();
  const reason = isRecord(status.action) ? status.action.reason : undefined;
  const isNamed = reason === "free_tier_limit" || reason === "account_rate_limit";
  if (!isNamed && limitFromText(message, now) === null) return null;
  return { limit: providerLimit(isLongWait ? next : null), message };
};

const openCode2LimitTypes = new Set([
  "provider.rate-limit",
  "provider.free-limit",
  "provider.go-limit",
  "provider.budget-limit",
  "provider.chatgpt-limit",
]);

/** `error` is OpenCode 2's `Session.StructuredError`; `retryAt` is when it means to try again itself. */
export const openCode2LimitOf = (
  error: unknown,
  retryAt: number | null = null,
  now = Date.now(),
): RunProviderLimit | null => {
  if (!isRecord(error)) return null;
  const text = nonEmpty(error.message);
  const said = `${text}\n${isRecord(error.response) ? nonEmpty(error.response.body) : ""}`;
  const after = typeof error.retryAfterMs === "number" ? now + error.retryAfterMs : null;
  const type = nonEmpty(error.type);
  const isLimit =
    openCode2LimitTypes.has(type) ||
    // Every 429 that is not a plain rate limit: used up for now when it says until when.
    (type === "provider.quota" && (after ?? readResetTime(said, now)) !== null);
  if (type.startsWith("provider.") && type !== "provider.unknown") {
    return isLimit && !needsPersonForProvider(said)
      ? providerLimit(after ?? readResetTime(said, now) ?? retryAt)
      : null;
  }
  return limitFromText(text, now);
};

/** The limit OpenCode 2 waits for inside the turn, once it is not worth waiting for. */
export const openCode2RetryLimitOf = (
  data: Record<string, unknown>,
  now = Date.now(),
): RunProviderLimit | null => {
  const at = typeof data.at === "number" ? data.at : null;
  return at === null || at - now <= maxOwnWaitMillis ? null : openCode2LimitOf(data.error, at, now);
};
