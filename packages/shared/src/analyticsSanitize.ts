/**
 * Scrubbing for everything that leaves for PostHog: error messages, stack
 * traces, screen paths and event properties. Shared by the server, the
 * desktop app and the mobile app so every platform redacts the same way.
 *
 * This is a safety net, not a licence: callers still send only the
 * metadata `analyticsEvents.ts` describes.
 *
 * Effect-free and ES2022, so the mobile app (Hermes) can bundle it.
 */

const maxMessageLength = 2_000;
const maxStackLength = 16_000;
const maxStackLines = 200;
const maxStringPropertyLength = 1_000;
const maxArrayItems = 100;
const maxObjectKeys = 100;
const maxPropertyDepth = 4;
const maxStackFrames = 50;

const redacted = "[redacted]";

const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const uuidSegmentPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `scheme://…` up to whitespace, a quote or a bracket. */
const urlPattern = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/gi;

const emailPattern = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;

const authSchemePattern = /\b(bearer|basic|token)(\s+)[a-z0-9._~+/=-]{8,}/gi;

/** `password=…`, `"api_key": "…"`, `token: …` and the like. */
const secretAssignmentPattern =
  /\b(password|passwd|pwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|session[_-]?token|authorization|cookie)("?\s*[=:]\s*"?)[^\s"'&,;]+/gi;

/** PostHog project tokens, project secret keys and personal API keys. */
const postHogKeyPattern = /\bph[csx]_[a-z0-9]+/gi;

/** Slack bot, user, app-level and legacy tokens. */
const slackTokenPattern = /\bx(?:ox[a-z]|app)-[a-z0-9-]+/gi;

/** OpenAI and Anthropic style keys (`sk-…`, `sk-proj-…`, `sk-ant-…`). */
const skKeyPattern = /\bsk-[a-z0-9_-]{16,}/gi;

const longHexPattern = /\b[0-9a-f]{32,}\b/gi;

/** A long run of base64 / base64url characters; kept only when it holds no digit or no letter. */
const longTokenPattern = /[a-z0-9+_-]{32,}={0,2}/gi;

const macHomePattern = /\/Users\/(?!\[user\])[^/\s:'"`)]+/g;
const linuxHomePattern = /\/home\/(?!\[user\])[^/\s:'"`)]+/g;
const windowsHomePattern = /\b([a-z]:[\\/]+Users[\\/]+)(?!\[user\])[^\\/\s:'"`)]+/gi;

const hasDigit = /\d/;
const hasLetter = /[a-z]/i;

/** Replaces the user's name in home directory paths on macOS, Linux and Windows. */
const redactHomeDirectories = (text: string): string =>
  text
    .replace(macHomePattern, "/Users/[user]")
    .replace(linuxHomePattern, "/home/[user]")
    .replace(windowsHomePattern, "$1[user]");

/**
 * Path segments whose next segment unlocks something on its own (an
 * invite, a shared link, a Slack icon), and the placeholder it becomes.
 * Such tokens are too short for the long-token rule.
 */
const capabilityAfterSegment: Readonly<Record<string, string>> = {
  invite: ":code",
  p: ":token",
  "slack-icons": ":token",
};

const redactCapabilityPath = (path: string): string => {
  const segments = path.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    const previous = (segments[index - 1] ?? "").toLowerCase();
    if (segments[index] !== "" && Object.hasOwn(capabilityAfterSegment, previous)) {
      segments[index] = capabilityAfterSegment[previous] ?? redacted;
    }
  }
  return segments.join("/");
};

/** A bare `/invite/…`, `/p/…` or `/slack-icons/…` path in text, outside a URL. */
const capabilityPathPattern = /(^|[\s"'`(=:])\/(invite|p|slack-icons)\/([^\s/?#"'`<>()[\]{}]+)/gi;

/**
 * Drops a URL's credentials, query and hash, and the token in a capability
 * path (`/invite/:code`, `/p/:token`, `/slack-icons/:token`); keeps its
 * scheme, host and the rest of its path.
 */
const scrubUrlText = (url: string): string => {
  const schemeEnd = url.indexOf("://") + 3;
  const scheme = url.slice(0, schemeEnd);
  let rest = url.slice(schemeEnd);
  const cut = rest.search(/[?#]/);
  if (cut !== -1) {
    rest = rest.slice(0, cut);
  }
  const pathStart = rest.indexOf("/");
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  const path = pathStart === -1 ? "" : rest.slice(pathStart);
  const at = authority.lastIndexOf("@");
  return `${scheme}${at === -1 ? authority : authority.slice(at + 1)}${redactCapabilityPath(path)}`;
};

const redactLongTokens = (text: string): string =>
  text
    .replace(longHexPattern, redacted)
    .replace(longTokenPattern, (match) =>
      hasDigit.test(match) && hasLetter.test(match) && !uuidSegmentPattern.test(match)
        ? redacted
        : match,
    );

const truncate = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/** What {@link sanitizeErrorMessage} does, without turning ids into `[id]`. */
const scrubText = (text: string): string =>
  redactLongTokens(
    redactHomeDirectories(
      text
        .replace(authSchemePattern, `$1$2${redacted}`)
        .replace(postHogKeyPattern, redacted)
        .replace(slackTokenPattern, redacted)
        .replace(skKeyPattern, redacted)
        .replace(urlPattern, scrubUrlText)
        .replace(
          capabilityPathPattern,
          (_match, before: string, segment: string) =>
            `${before}/${segment}/${capabilityAfterSegment[segment.toLowerCase()] ?? redacted}`,
        )
        .replace(secretAssignmentPattern, `$1$2${redacted}`)
        .replace(emailPattern, "[email]"),
    ),
  );
/**
 * Removes what could identify a person or unlock an account from an error
 * message: emails, URL credentials, queries and hashes, auth headers,
 * PostHog / Slack / OpenAI / Anthropic keys, long hex or base64 tokens and
 * the user's name in home directory paths. Ids become `[id]`, so the same
 * failure groups together in error tracking.
 */
export const sanitizeErrorMessage = (message: string): string =>
  truncate(scrubText(message).replace(uuidPattern, "[id]"), maxMessageLength);

/** A stack line that names a frame (V8's `at …`, or Firefox / Safari / Hermes' `fn@file:1:2`). */
const isFrameLine = (line: string): boolean =>
  /^\s*at\s/.test(line) || /^[^\s@]*@\S*:\d+(?::\d+)?\s*$/.test(line.trim());

/** A frame's location: keeps file names, chunk names and line / column numbers. */
const sanitizeFrameLocation = (text: string): string =>
  redactHomeDirectories(
    text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@()]+@)?([^\s?#()]*)[?#][^\s:)]*/gi, "$1$3"),
  ).replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@()]+@/gi, "$1");

/**
 * Scrubs a stack trace while keeping what symbolication needs: file and
 * chunk names, and line and column numbers. Home directory names and URL
 * queries go; the message lines get {@link sanitizeErrorMessage}.
 */
export const sanitizeStackTrace = (stack: string): string =>
  truncate(
    stack
      .split("\n")
      .slice(0, maxStackLines)
      .map((line) => (isFrameLine(line) ? sanitizeFrameLocation(line) : sanitizeErrorMessage(line)))
      .join("\n"),
    maxStackLength,
  );

/**
 * Route segments whose next segment is an id, and the placeholder it
 * becomes. Anything else that looks like an id (a UUID, a number, a long
 * random token) becomes `:id` too.
 */
const idAfterSegment: Readonly<Record<string, string>> = {
  workspaces: ":id",
  workspace: ":id",
  channels: ":id",
  channel: ":id",
  conversations: ":id",
  conversation: ":id",
  doc: ":id",
  docs: ":id",
  space: ":id",
  spaces: ":id",
  thread: ":id",
  threads: ":id",
  messages: ":id",
  members: ":id",
  invite: ":code",
  p: ":token",
  "slack-icons": ":token",
};

const looksLikeId = (segment: string): boolean =>
  uuidSegmentPattern.test(segment) ||
  /^\d+$/.test(segment) ||
  (segment.length >= 16 && hasDigit.test(segment) && /^[a-z0-9_-]+$/i.test(segment));

const sanitizePath = (path: string): string => {
  const segments = path.split("/");
  const out: Array<string> = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const previous = index > 0 ? (segments[index - 1] ?? "").toLowerCase() : "";
    const placeholder = Object.hasOwn(idAfterSegment, previous)
      ? idAfterSegment[previous]
      : undefined;
    if (segment === "") {
      out.push(segment);
    } else if (placeholder !== undefined) {
      out.push(placeholder);
    } else if (segment.includes("@")) {
      out.push(":redacted");
    } else if (looksLikeId(segment)) {
      out.push(":id");
    } else {
      out.push(segment);
    }
  }
  return redactHomeDirectories(out.join("/"));
};

/**
 * Turns a URL or path into a route template: no `file://` location (only the
 * file name stays), no credentials, query or hash, and every id replaced by
 * a placeholder (`/workspaces/:id/channels/:id`, `/invite/:code`, `/p/:token`).
 */
export const sanitizeUrlOrPath = (raw: string): string => {
  const trimmed = raw.trim();
  const withoutTail = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (/^file:\/\//i.test(withoutTail)) {
    const name = withoutTail.split(/[\\/]/).pop() ?? "";
    return `/${name}`;
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/i.exec(withoutTail);
  if (schemeMatch !== null) {
    const [, scheme = "", authority = "", path = ""] = schemeMatch;
    const at = authority.lastIndexOf("@");
    const host = at === -1 ? authority : authority.slice(at + 1);
    return `${scheme.toLowerCase()}${host.toLowerCase()}${sanitizePath(path)}`;
  }
  return sanitizePath(withoutTail);
};

/**
 * Property keys never sent, matched case-insensitively on each word of the
 * key (`user_email`, `displayName` and `doc-title` all match).
 */
const forbiddenKeyWords: ReadonlySet<string> = new Set([
  "email",
  "name",
  "displayname",
  "password",
  "token",
  "secret",
  "authorization",
  "cookie",
  "body",
  "text",
  "content",
  "message",
  "prompt",
  "diff",
  "html",
  "subject",
  "title",
  "filename",
  "filepath",
  "path",
  "url",
]);

/** PostHog's own URL properties: kept, as route templates. */
const urlPropertyKeys: ReadonlySet<string> = new Set([
  "$current_url",
  "$pathname",
  "$referrer",
  "$initial_current_url",
  "$initial_pathname",
  "$initial_referrer",
  "$screen_name",
  "screen",
  "route",
]);

const keyWords = (key: string): Array<string> =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/** Whether a property key may hold free text or a secret. */
export const isForbiddenPropertyKey = (key: string): boolean => {
  if (urlPropertyKeys.has(key)) {
    return false;
  }
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    forbiddenKeyWords.has(compact) || keyWords(key).some((word) => forbiddenKeyWords.has(word))
  );
};

const sanitizeValue = (value: unknown, depth: number): unknown => {
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    return truncate(scrubText(value), maxStringPropertyLength);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (depth >= maxPropertyDepth) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, maxArrayItems)
      .map((item) => sanitizeValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    return sanitizeRecord(value, depth + 1);
  }
  // Functions, symbols, bigints and undefined never leave.
  return undefined;
};

const sanitizeRecord = (props: object, depth: number): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const key of Object.keys(props)) {
    const value: unknown = Reflect.get(props, key);
    if (kept >= maxObjectKeys) {
      break;
    }
    if (key === "__proto__" || isForbiddenPropertyKey(key)) {
      continue;
    }
    const clean =
      urlPropertyKeys.has(key) && typeof value === "string"
        ? sanitizeUrlOrPath(value)
        : sanitizeValue(value, depth);
    if (clean !== undefined) {
      out[key] = clean;
      kept += 1;
    }
  }
  return out;
};

/**
 * Drops keys that may hold free text or secrets ({@link isForbiddenPropertyKey}),
 * scrubs every string as {@link sanitizeErrorMessage} does (ids stay), turns URL properties
 * into route templates, and keeps at most a few levels of nesting.
 */
export const sanitizeProperties = (
  props: Readonly<Record<string, unknown>>,
): Record<string, unknown> => sanitizeRecord(props, 0);

/** One frame of a stack trace, in PostHog's `$exception_list` raw frame shape. */
export interface AnalyticsStackFrame {
  readonly platform: string;
  readonly filename: string;
  readonly function: string;
  readonly lineno?: number;
  readonly colno?: number;
  readonly in_app: boolean;
}

const v8FramePattern =
  /^\s*at\s+(?:(.*?)\s+\((.*?)(?::(\d+))?(?::(\d+))?\)|(.*?)(?::(\d+))?(?::(\d+))?)\s*$/;
const geckoFramePattern = /^\s*(.*?)@(.*?)(?::(\d+))?(?::(\d+))?\s*$/;

const isInApp = (filename: string): boolean =>
  filename !== "" &&
  !filename.includes("/node_modules/") &&
  !filename.startsWith("node:") &&
  filename !== "native" &&
  filename !== "<anonymous>" &&
  !filename.startsWith("internal/");

const lineNumber = (value: string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const makeFrame = (
  platform: string,
  rawFunction: string | undefined,
  rawFile: string | undefined,
  line: string | undefined,
  column: string | undefined,
): AnalyticsStackFrame => {
  const filename = sanitizeFrameLocation((rawFile ?? "").trim());
  const fn = (rawFunction ?? "").trim().replace(/^async\s+/, "");
  const lineno = lineNumber(line);
  const colno = lineNumber(column);
  return {
    platform,
    filename,
    function: fn === "" ? "?" : truncate(fn, 200),
    ...(lineno === undefined ? {} : { lineno }),
    ...(colno === undefined ? {} : { colno }),
    in_app: isInApp(filename),
  };
};

/**
 * Parses a V8, Firefox, Safari or Hermes stack trace into PostHog raw
 * frames, oldest call first (PostHog's order), with scrubbed file names.
 */
export const parseStackFrames = (
  stack: string | undefined,
  platform = "node:javascript",
): Array<AnalyticsStackFrame> => {
  if (stack === undefined || stack === "") {
    return [];
  }
  const frames: Array<AnalyticsStackFrame> = [];
  for (const line of stack.split("\n").slice(0, maxStackLines)) {
    if (frames.length >= maxStackFrames) {
      break;
    }
    if (/^\s*at\s/.test(line)) {
      const match = v8FramePattern.exec(line);
      if (match !== null) {
        const [, fn, file, l1, c1, bareFile, l2, c2] = match;
        frames.push(
          file === undefined
            ? makeFrame(platform, undefined, bareFile, l2, c2)
            : makeFrame(platform, fn, file, l1, c1),
        );
      }
      continue;
    }
    if (isFrameLine(line)) {
      const match = geckoFramePattern.exec(line);
      if (match !== null) {
        const [, fn, file, l, c] = match;
        frames.push(makeFrame(platform, fn, file, l, c));
      }
    }
  }
  return frames.reverse();
};
