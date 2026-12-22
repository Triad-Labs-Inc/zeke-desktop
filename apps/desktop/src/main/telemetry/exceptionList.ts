import { parseStackFrames, sanitizeErrorMessage } from "@zeke/shared/analyticsSanitize";
import { Cause } from "effect";

/**
 * PostHog's `$exception_list` for an error caught in the main process: the
 * error first, then its causes, each with a scrubbed type and message and
 * stack frames PostHog can symbolicate against the release's uploaded
 * source maps. The same shape as the server's
 * (`apps/server/src/analytics/postHogAnalytics.ts`).
 */

/** At most this many errors of a `cause` chain go into one list. */
const maxCauseChain = 5;

interface DescribedError {
  readonly type: string;
  readonly message: string;
  readonly stack: string | undefined;
  readonly cause: unknown;
}

const stringOr = (value: unknown, fallback: string): string =>
  typeof value === "string" && value !== "" ? value : fallback;

const describeError = (error: unknown): DescribedError => {
  if (Cause.isCause(error)) {
    return describeError(Cause.squash(error));
  }
  if (error instanceof Error) {
    const tag: unknown = Reflect.get(error, "_tag");
    return {
      type: stringOr(tag, stringOr(error.name, "Error")),
      message: error.message,
      stack: error.stack,
      cause: error.cause,
    };
  }
  if (typeof error === "object" && error !== null) {
    const tag: unknown = Reflect.get(error, "_tag");
    const message: unknown = Reflect.get(error, "message");
    return {
      type: stringOr(tag, "Error"),
      message: stringOr(message, ""),
      stack: undefined,
      cause: undefined,
    };
  }
  if (typeof error === "string") {
    return { type: "Error", message: error, stack: undefined, cause: undefined };
  }
  return {
    type: "Error",
    message: `Non-error value thrown (${typeof error})`,
    stack: undefined,
    cause: undefined,
  };
};

/**
 * `posthog-cli sourcemap inject` (the release job) adds a line to each
 * built file that records, in `globalThis._posthogChunkIds`, a stack taken
 * in that file and the id of its uploaded source map. Each stack's top
 * frame names the file, so frames from it can carry the `chunk_id`
 * PostHog symbolicates by, as posthog-js does in the window.
 */
let chunkIdsSeen: object | undefined;
let chunkIdsSeenCount = 0;
let chunkIdsByFile = new Map<string, string>();

const chunkIdsByFilename = (): ReadonlyMap<string, string> => {
  const injected: unknown = Reflect.get(globalThis, "_posthogChunkIds");
  if (typeof injected !== "object" || injected === null) {
    return chunkIdsByFile;
  }
  const entries: ReadonlyArray<[string, unknown]> = Object.entries(injected);
  // Each built file adds its entry once, when it loads: a new count means a new file.
  if (injected === chunkIdsSeen && entries.length === chunkIdsSeenCount) {
    return chunkIdsByFile;
  }
  const next = new Map<string, string>();
  for (const [stack, chunkId] of entries) {
    if (typeof chunkId !== "string") {
      continue;
    }
    const top = parseStackFrames(stack).findLast((frame) => frame.filename !== "");
    if (top !== undefined) {
      next.set(top.filename, chunkId);
    }
  }
  chunkIdsSeen = injected;
  chunkIdsSeenCount = entries.length;
  chunkIdsByFile = next;
  return next;
};

const framesOf = (stack: string | undefined) => {
  const chunkIds = chunkIdsByFilename();
  // `parseStackFrames` scrubs each frame's file name (home folders, queries).
  return parseStackFrames(stack, "node:javascript").map((frame) => {
    const chunkId = chunkIds.get(frame.filename);
    return chunkId === undefined ? frame : { ...frame, chunk_id: chunkId };
  });
};

export const exceptionList = (error: unknown, handled: boolean) => {
  const list: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && list.length < maxCauseChain) {
    const described = describeError(current);
    list.push({
      type: sanitizeErrorMessage(described.type),
      value: sanitizeErrorMessage(described.message),
      mechanism: { type: "generic", handled, synthetic: !(current instanceof Error) },
      stacktrace: { type: "raw", frames: framesOf(described.stack) },
    });
    current = described.cause;
  }
  return list;
};
