import {
  type AnalyticsConversationKind,
  type AnalyticsEventMap,
  type AnalyticsEventName,
  type AnalyticsSuperProperties,
  analyticsWorkspaceGroupType,
  postHogIngestPathPrefix,
} from "@zeke/shared/analyticsEvents";
import {
  sanitizeErrorMessage,
  sanitizeProperties,
  sanitizeStackTrace,
  sanitizeUrlOrPath,
} from "@zeke/shared/analyticsSanitize";
import type { MobileBuild } from "@zeke/shared/desktopSignIn";
import { serverOriginProblem } from "@zeke/shared/serverOrigins";

/**
 * Product analytics and error tracking on the phone, in plain TypeScript so
 * Vitest runs it; `platform/analytics.ts` hands it `posthog-react-native`.
 *
 * Nothing is sent unless the build carries a PostHog project token
 * (`EXPO_PUBLIC_POSTHOG_TOKEN`) and both the phone and the account leave
 * "Send usage and crash diagnostics" on (`state/diagnosticsController.ts`).
 * Session replay is apart: off until the person asks for it. Identity is
 * pseudonymous: the account's opaque id and the workspace's, never an email
 * or a name. Properties are the
 * metadata `@zeke/shared/analyticsEvents` describes, and every event passes
 * `scrubEventProperties` on its way out.
 */

export interface TelemetryConfig {
  /** The project token (`phc_...`): public by design. */
  readonly projectToken: string;
  /** Where events go: the server's `/ingest` proxy, or a development build's own choice. */
  readonly host: string;
}

/** The same rule as the desktop build's (`apps/desktop/src/telemetryBuild.ts`). */
const projectTokenPattern = /^phc_[A-Za-z0-9_-]{8,200}$/;

/** A PostHog project token, or `undefined` for anything else (unset, blank, or a secret key). */
export const postHogProjectTokenOf = (raw: string | undefined): string | undefined => {
  const token = raw?.trim() ?? "";
  return projectTokenPattern.test(token) ? token : undefined;
};

/**
 * Whether and where this build sends analytics. An installed build always
 * sends through its server's `/ingest` proxy (`https://work.zeke.so/ingest`),
 * which ad blockers leave alone. A development build may name another place
 * with `EXPO_PUBLIC_POSTHOG_INGEST_URL` (an origin, such as a tunnel's or
 * PostHog's own); a malformed one falls back to the server's proxy.
 */
export const resolveTelemetryConfig = (input: {
  readonly build: MobileBuild;
  readonly serverOrigin: string;
  readonly projectToken: string | undefined;
  readonly ingestUrl: string | undefined;
}): TelemetryConfig | undefined => {
  const projectToken = postHogProjectTokenOf(input.projectToken);
  if (projectToken === undefined) {
    return undefined;
  }
  const ingestUrl = input.ingestUrl?.trim() ?? "";
  const host =
    input.build === "development" &&
    ingestUrl !== "" &&
    serverOriginProblem("EXPO_PUBLIC_POSTHOG_INGEST_URL", ingestUrl) === undefined
      ? ingestUrl
      : `${input.serverOrigin}${postHogIngestPathPrefix}`;
  return { projectToken, host };
};

/** Screens by their first route segment; a route with an id becomes its kind alone. */
const screenNames: Readonly<Record<string, string>> = {
  index: "/",
  "sign-in": "/sign-in",
  invite: "/invite",
  "create-workspace": "/create-workspace",
  "workspace-picker": "/workspace-picker",
  channels: "/channels",
  doc: "/doc",
  "docs-settings": "/docs-settings",
  invites: "/invites",
  later: "/later",
  members: "/members",
  "notification-settings": "/notification-settings",
  personal: "/personal",
  search: "/search",
  share: "/share",
  "shared-with-me": "/shared-with-me",
  "slack-settings": "/slack-settings",
  space: "/space",
  threads: "/threads",
  "workspace-settings": "/workspace-settings",
  you: "/you",
};

const tabNames: Readonly<Record<string, string>> = {
  home: "/home",
  dms: "/dms",
  docs: "/docs",
  inbox: "/inbox",
};

/**
 * The screen to report for Expo Router's segments: a fixed name such as
 * `/home`, `/channel`, `/thread` or `/doc`, never an id or a raw path. A
 * route this list does not know is `/other`.
 */
export const analyticsScreenOf = (segments: ReadonlyArray<string>): string => {
  const [first, second, third] = segments;
  if (first === undefined) {
    return "/";
  }
  if (first === "(tabs)") {
    return (second === undefined ? undefined : tabNames[second]) ?? "/home";
  }
  if (first === "channel") {
    return third === "thread" ? "/thread" : third === "details" ? "/channel/details" : "/channel";
  }
  return Object.hasOwn(screenNames, first) ? (screenNames[first] ?? "/other") : "/other";
};

/** A conversation row's kind as analytics names it; notes to self count as a DM. */
export const conversationKindOf = (
  rowKind: "channel" | "dm" | "group" | "notes" | undefined,
): AnalyticsConversationKind =>
  rowKind === "channel" ? "channel" : rowKind === "group" ? "group-dm" : "dm";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Events never sent: autocaptured touches carry the text of what was touched. */
const droppedEvents: ReadonlySet<string> = new Set(["$autocapture", "$rageclick"]);

/** PostHog properties never sent. */
const droppedPostHogKeys: ReadonlySet<string> = new Set([
  // The name the owner gave the phone, such as "Ada's iPhone".
  "$device_name",
  "$ip",
  // Breadcrumbs: free text the app never records, dropped in case a library does.
  "$exception_steps",
]);

/** PostHog properties that hold a location: kept as route templates. */
const urlPostHogKeys: ReadonlySet<string> = new Set([
  "$current_url",
  "$pathname",
  "$referrer",
  "$screen_name",
  "$initial_current_url",
  "$initial_pathname",
  "$initial_referrer",
  "$session_entry_url",
]);

/** Frame fields that could carry source text; the location is enough to symbolicate. */
const droppedFrameKeys: ReadonlySet<string> = new Set([
  "vars",
  "context_line",
  "pre_context",
  "post_context",
]);

const scrubFrame = (frame: unknown): unknown => {
  if (!isRecord(frame)) {
    return frame;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frame)) {
    if (droppedFrameKeys.has(key)) {
      continue;
    }
    out[key] =
      (key === "filename" || key === "abs_path") && typeof value === "string"
        ? sanitizeUrlOrPath(value)
        : key === "function" && typeof value === "string"
          ? sanitizeErrorMessage(value)
          : value;
  }
  return out;
};

const scrubException = (entry: unknown): unknown => {
  if (!isRecord(entry)) {
    return entry;
  }
  const out: Record<string, unknown> = { ...entry };
  if (typeof entry["type"] === "string") {
    out["type"] = sanitizeErrorMessage(entry["type"]);
  }
  if (typeof entry["value"] === "string") {
    out["value"] = sanitizeErrorMessage(entry["value"]);
  }
  const stacktrace = entry["stacktrace"];
  if (isRecord(stacktrace) && Array.isArray(stacktrace["frames"])) {
    const frames: ReadonlyArray<unknown> = stacktrace["frames"];
    out["stacktrace"] = { ...stacktrace, frames: frames.map(scrubFrame) };
  }
  return out;
};

const scrubStrings = (value: unknown): unknown =>
  typeof value === "string"
    ? sanitizeErrorMessage(value)
    : Array.isArray(value)
      ? value.map((item: unknown) => (typeof item === "string" ? sanitizeErrorMessage(item) : item))
      : value;

/**
 * What PostHog may send of an event's properties, or `null` to drop the
 * event: the `before_send` of every event, the SDK's own included.
 *
 * Our own properties go through `sanitizeProperties` (keys that may hold
 * text are dropped, strings scrubbed). PostHog's `$` properties are its
 * metadata and stay, except the phone's name, the address and breadcrumbs;
 * locations become route templates; an exception keeps its frames'
 * positions for symbolication but its messages are scrubbed.
 */
export const scrubEventProperties = (
  event: string,
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> | null => {
  if (droppedEvents.has(event)) {
    return null;
  }
  // A replay's snapshot is the native recorder's, already masked; rewriting
  // it would break it. The phone's name and address still never go.
  if (event === "$snapshot") {
    return Object.fromEntries(
      Object.entries(properties).filter(([key]) => !droppedPostHogKeys.has(key)),
    );
  }
  const own: Record<string, unknown> = {};
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (!key.startsWith("$")) {
      own[key] = value;
    } else if (droppedPostHogKeys.has(key)) {
      continue;
    } else if (key === "$exception_list" && Array.isArray(value)) {
      const list: ReadonlyArray<unknown> = value;
      kept[key] = list.map(scrubException);
    } else if (key.startsWith("$exception_") && key !== "$exception_list") {
      kept[key] = scrubStrings(value);
    } else if (urlPostHogKeys.has(key) && typeof value === "string") {
      kept[key] = sanitizeUrlOrPath(value);
    } else {
      kept[key] = value;
    }
  }
  return { ...sanitizeProperties(own), ...kept };
};

/**
 * A copy of what was thrown with its message and stack scrubbed, so even
 * the SDK's own parsing of it never sees an email, a token or a home
 * directory. Frame locations stay for symbolication.
 */
export const sanitizedErrorOf = (error: unknown): Error => {
  if (error instanceof Error) {
    const copy = new Error(sanitizeErrorMessage(error.message));
    copy.name = sanitizeErrorMessage(error.name === "" ? "Error" : error.name);
    if (typeof error.stack === "string") {
      copy.stack = sanitizeStackTrace(error.stack);
    }
    return copy;
  }
  return new Error(
    typeof error === "string"
      ? sanitizeErrorMessage(error)
      : `Non-error value thrown (${typeof error})`,
  );
};

/** The subset of `posthog-react-native` analytics uses, so tests can stand in for it. */
export interface AnalyticsClient {
  readonly register: (properties: Readonly<Record<string, string>>) => void;
  readonly capture: (event: string, properties: Readonly<Record<string, unknown>>) => void;
  readonly identify: (distinctId: string) => void;
  readonly group: (groupType: string, groupKey: string) => void;
  /** Forgets one super property (`$groups`, the workspace the person left). */
  readonly unregister: (property: string) => void;
  readonly reset: () => void;
  readonly optIn: () => void;
  readonly optOut: () => void;
  /** Session replay records only between these two; a new client does not record. */
  readonly startReplay: () => void;
  readonly stopReplay: () => void;
  readonly captureException: (error: Error, properties: Readonly<Record<string, unknown>>) => void;
}

/** What analytics needs to know of the session: ids and counts, never a name or an email. */
export interface AnalyticsSession {
  readonly accountId: string | null;
  readonly workspaceId: string | null;
  readonly accountCount: number;
  readonly workspaceCount: number;
  /** A Google sign-in is being exchanged: the next account is a new sign-in. */
  readonly signingIn: boolean;
  /** The active account is being signed out: the next account follows a sign-out. */
  readonly signingOut: boolean;
}

export const noAnalyticsSession: AnalyticsSession = {
  accountId: null,
  workspaceId: null,
  accountCount: 0,
  workspaceCount: 0,
  signingIn: false,
  signingOut: false,
};

/** What the person allows, and the account it is known for (`DiagnosticsSnapshot`). */
export interface AnalyticsChoices {
  readonly accountId: string | null;
  readonly enabled: boolean;
  readonly sessionReplay: boolean;
}

/** Events captured before the person's choice is known, sent once it says yes. */
const maxPendingEvents = 25;

interface Pending {
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

export type MobileAnalytics = ReturnType<typeof createMobileAnalytics>;

/**
 * The phone's analytics. While the choice of whoever is signed in is not
 * known (at launch, or for an account the server has not answered for yet),
 * events wait (at most a few), and nothing is sent or recorded. Off, nothing
 * is sent, and the PostHog client is not even made if it never was on.
 * Without a {@link TelemetryConfig} every method does nothing.
 */
export const createMobileAnalytics = (options: {
  readonly config: TelemetryConfig | undefined;
  /** `mayCapture`: whether what the library captures by itself, such as a crash, may go now. */
  readonly createClient: (config: TelemetryConfig, mayCapture: () => boolean) => AnalyticsClient;
  readonly superProperties: AnalyticsSuperProperties;
}) => {
  const { config } = options;
  let client: AnalyticsClient | undefined;
  let status: "waiting" | "on" | "off" = "waiting";
  let optedIn = false;
  let recording = false;
  let choices: AnalyticsChoices | undefined;
  let pending: Array<Pending> = [];
  let session: AnalyticsSession = noAnalyticsSession;
  /** The last workspace the account was in, so a pass through the picker still counts as a switch. */
  let lastWorkspaceId: string | null = null;
  /** Who the client was told about, reconciled with `session` whenever analytics is on. */
  let toldAccountId: string | null = null;
  let toldWorkspaceId: string | null = null;

  /** The platform, version and environment on every event; `reset` clears them, so again after it. */
  const registerSuperProperties = (to: AnalyticsClient) => {
    to.register(
      Object.fromEntries(
        Object.entries(options.superProperties).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      ),
    );
  };

  const enqueue = (item: Pending) => {
    if (config === undefined || status === "off") {
      return;
    }
    if (status === "on") {
      client?.capture(item.event, item.properties);
    } else if (pending.length < maxPendingEvents) {
      pending.push(item);
    }
  };

  /** Forgets who the client was told about when it is no longer them, or no longer their workspace. */
  const forgetLastIdentity = (from: AnalyticsClient) => {
    if (toldAccountId !== null && toldAccountId !== session.accountId) {
      // A new person: a fresh id, and no group of the last one.
      from.reset();
      registerSuperProperties(from);
      toldAccountId = null;
      toldWorkspaceId = null;
    } else if (session.workspaceId === null && toldWorkspaceId !== null) {
      // Out of every workspace: later events join none.
      from.unregister("$groups");
      toldWorkspaceId = null;
    }
  };

  /** Tells the client who is signed in and their workspace, when either changed. */
  const tellIdentity = (to: AnalyticsClient) => {
    if (session.accountId !== null && toldAccountId !== session.accountId) {
      to.identify(session.accountId);
      toldAccountId = session.accountId;
    }
    if (session.workspaceId !== null && toldWorkspaceId !== session.workspaceId) {
      to.group(analyticsWorkspaceGroupType, session.workspaceId);
      toldWorkspaceId = session.workspaceId;
    }
  };

  const setRecording = (wanted: boolean) => {
    if (client === undefined || recording === wanted) {
      return;
    }
    recording = wanted;
    if (wanted) {
      client.startReplay();
    } else {
      client.stopReplay();
    }
  };

  const track = <E extends AnalyticsEventName>(event: E, properties: AnalyticsEventMap[E]) => {
    enqueue({ event, properties: sanitizeProperties(properties) });
  };

  /** Brings the client in line with the choices and who is signed in. */
  const settle = (telemetry: TelemetryConfig) => {
    const known =
      choices !== undefined &&
      (session.accountId === null || session.accountId === choices.accountId);
    status = !known ? "waiting" : choices?.enabled === true ? "on" : "off";
    if (status === "waiting") {
      setRecording(false);
      return;
    }
    if (status === "off") {
      pending = [];
      // Before opting out: the library starts a replay stopped any later again on `optIn`.
      setRecording(false);
      if (optedIn) {
        optedIn = false;
        client?.optOut();
      }
      return;
    }
    if (client === undefined) {
      client = options.createClient(telemetry, () => status === "on");
      registerSuperProperties(client);
    }
    // Before `optIn`, so nothing goes out as whoever was signed in before.
    forgetLastIdentity(client);
    if (!optedIn) {
      optedIn = true;
      client.optIn();
    }
    tellIdentity(client);
    setRecording(choices?.sessionReplay === true);
    const waited = pending;
    pending = [];
    waited.forEach(enqueue);
  };

  return {
    /** Whether this build can send analytics at all (a project token is set). */
    available: config !== undefined,

    track,

    /**
     * The session or the person's choices changed: starts or stops sending
     * and recording at once, tells PostHog who is signed in (their account's
     * id) and which workspace they are in, and records sign-ins, sign-outs
     * and switches of account or workspace. Turned off, it sends nothing
     * more, not even that.
     */
    sessionChanged: (next: AnalyticsSession, nextChoices: AnalyticsChoices) => {
      if (config === undefined) {
        return;
      }
      const previous = session;
      const accountChanged = next.accountId !== previous.accountId;
      if (accountChanged && previous.accountId !== null && previous.signingOut) {
        // Recorded as the person who signed out, before the client forgets them.
        track("user_signed_out", {});
      }
      if (accountChanged && status === "waiting" && previous.accountId !== null) {
        // The last account's choice never came, and its events are not the next one's.
        pending = [];
      }
      session = next;
      choices = nextChoices;
      if (accountChanged) {
        lastWorkspaceId = null;
      }
      settle(config);
      if (accountChanged && next.accountId !== null) {
        if (previous.signingIn) {
          track("user_signed_in", { method: "google" });
        } else if (previous.accountId !== null && !previous.signingOut) {
          track("account_switched", { account_count: next.accountCount });
        }
      }
      if (next.workspaceId !== null) {
        if (!accountChanged && lastWorkspaceId !== null && lastWorkspaceId !== next.workspaceId) {
          track("workspace_switched", { workspace_count: next.workspaceCount });
        }
        lastWorkspaceId = next.workspaceId;
      }
    },

    /** Reports an error, scrubbed, with metadata properties. Nothing waits for the choice. */
    captureException: (error: unknown, properties: Readonly<Record<string, unknown>> = {}) => {
      if (client === undefined || status !== "on") {
        return;
      }
      client.captureException(sanitizedErrorOf(error), sanitizeProperties(properties));
    },
  };
};
