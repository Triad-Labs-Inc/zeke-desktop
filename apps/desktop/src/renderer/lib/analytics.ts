import type { TelemetryViewEncoded } from "@zeke/shared";
import { analyticsWorkspaceGroupType } from "@zeke/shared/analyticsEvents";
import {
  sanitizeErrorMessage,
  sanitizeProperties,
  sanitizeUrlOrPath,
} from "@zeke/shared/analyticsSanitize";
import type { CaptureResult, PostHog, PostHogConfig } from "posthog-js/dist/module.no-external";
import type { AnalyticsClient, AnalyticsIdentity } from "./analyticsClient.ts";
import { noCaptureClass } from "./noCapture.ts";

/**
 * The window's product analytics, session replay and error tracking with
 * PostHog, kept to what cannot identify anyone or show what they wrote:
 *
 * - Pseudonymous: the person is their opaque user id, the workspace its
 *   opaque id as a PostHog group. Never an email, a name or a title.
 * - No autocapture, no automatic page views, rage or dead clicks or
 *   heatmaps: only typed events (`@zeke/shared/analyticsEvents`), screens
 *   as route templates (`/channel`, `/settings/general`) and errors.
 * - Session replay is off until the person asks for it in Settings ›
 *   General, apart from diagnostics: PostHog starts with recording disabled
 *   and records only while both switches are on. It masks every input and every piece of text
 *   (`maskTextSelector: "*"`), masks attributes that can hold names or
 *   addresses (`maskAttribute`), records no network request, header, body
 *   or console line, and leaves out everything inside `ph-no-capture`:
 *   messages, composers, documents, sheets, decks, Studio and search
 *   results, every picture, video and PDF (`zeke-file:`), and every
 *   dialog, menu, popover and tooltip (`noCapture.ts`).
 * - `before_send` (`scrubPostHogEvent`) scrubs every event, exception and
 *   address with `@zeke/shared/analyticsSanitize` before it leaves.
 * - It loads nothing from anywhere: the bundle without external
 *   dependencies, with the recorder and exception capture compiled in
 *   (`startAnalytics.ts`), and the window's policy allows `script-src
 *   'self'` only.
 *
 * This file holds the rules; `startAnalytics.ts` plugs in the real
 * PostHog, so tests drive these with a fake one.
 */

/** The PostHog calls this needs; tests pass a fake. */
export type PostHogLike = Pick<
  PostHog,
  | "opt_in_capturing"
  | "opt_out_capturing"
  | "startSessionRecording"
  | "stopSessionRecording"
  | "identify"
  | "group"
  | "resetGroups"
  | "reset"
  | "register"
  | "unregister"
  | "capture"
  | "captureException"
> & {
  init(token: string, config: Partial<PostHogConfig>): unknown;
};

/**
 * Attributes session replay may record as they are: what draws the page,
 * never what names a person, a channel or a file (`title`, `alt`,
 * `aria-label`, `href`, `src`, `placeholder`, `value`, `data-*`…).
 */
const recordedAttributes: ReadonlySet<string> = new Set([
  "class",
  "style",
  "role",
  "type",
  "id",
  "tabindex",
  "disabled",
  "hidden",
  "width",
  "height",
  "viewBox",
  "d",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "x",
  "y",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "points",
  "transform",
  "xmlns",
  "aria-hidden",
  "aria-expanded",
  "aria-selected",
  "aria-checked",
  "aria-pressed",
  "aria-disabled",
  "aria-current",
  "data-state",
  "data-slot",
  "data-side",
  "data-checked",
  "data-disabled",
  "data-highlighted",
]);

/** Replaces any attribute not known to be harmless. */
export const maskAttribute = (name: string, value: string): string =>
  recordedAttributes.has(name) ? value : "*";

/**
 * PostHog's own properties that hold an address (`$current_url`,
 * `$session_entry_url`, `$initial_pathname`, `$referrer`, `$host`…), which
 * become the screen on show or a route template.
 */
const isUrlProperty = (key: string) =>
  key.startsWith("$") && /url|pathname|referrer|referring_domain|^\$host$/.test(key);

/** The two that name the page on show, which become the screen. */
const currentPageKeys: ReadonlySet<string> = new Set(["$current_url", "$pathname"]);

/** PostHog's own properties that can hold page text; they never leave. */
const droppedPostHogKeys: ReadonlySet<string> = new Set([
  "$elements",
  "$elements_chain",
  "$el_text",
  "$external_click_url",
  "title",
  "$title",
]);

/** Parts of a stack frame that hold source lines; they never leave. */
const droppedFrameKeys: ReadonlySet<string> = new Set([
  "context_line",
  "pre_context",
  "post_context",
  "vars",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

const scrubException = (exception: unknown): unknown => {
  if (!isRecord(exception)) {
    return exception;
  }
  const out: Record<string, unknown> = { ...exception };
  if (typeof exception["type"] === "string") {
    out["type"] = sanitizeErrorMessage(exception["type"]);
  }
  if (typeof exception["value"] === "string") {
    out["value"] = sanitizeErrorMessage(exception["value"]);
  }
  const stacktrace = exception["stacktrace"];
  if (isRecord(stacktrace) && Array.isArray(stacktrace["frames"])) {
    out["stacktrace"] = { ...stacktrace, frames: stacktrace["frames"].map(scrubFrame) };
  }
  return out;
};

const looksLikeAddress = (value: string) => /^[a-z][a-z0-9+.-]*:|^[/\\]/i.test(value);

/** A replay custom event's payload: its addresses become the screen on show, or a route template. */
const scrubCustomPayload = (payload: unknown, screen: string | null): unknown => {
  if (typeof payload === "string") {
    return looksLikeAddress(payload) ? (screen ?? sanitizeUrlOrPath(payload)) : payload;
  }
  if (!isRecord(payload)) {
    return payload;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    out[key] =
      typeof value === "string" && (key === "href" || looksLikeAddress(value))
        ? key === "href"
          ? (screen ?? sanitizeUrlOrPath(value))
          : sanitizeUrlOrPath(value)
        : value;
  }
  return out;
};

/**
 * A replay's events record the page's address in its meta events
 * (`type: 4`) and in PostHog's custom events (`type: 5`, such as
 * `$url_changed` and `$pageview`), which for the window is a `file://`
 * path that can hold the person's home folder: it becomes the screen on
 * show. Everything else in a replay is already masked by the recorder's
 * options.
 */
const scrubSnapshotData = (data: unknown, screen: string | null): unknown => {
  if (!Array.isArray(data)) {
    return data;
  }
  return data.map((item: unknown) => {
    if (!isRecord(item) || !isRecord(item["data"])) {
      return item;
    }
    const inner = item["data"];
    if (item["type"] === 4) {
      const href = inner["href"];
      return typeof href === "string"
        ? { ...item, data: { ...inner, href: screen ?? sanitizeUrlOrPath(href) } }
        : item;
    }
    if (item["type"] === 5 && "payload" in inner) {
      return { ...item, data: { ...inner, payload: scrubCustomPayload(inner["payload"], screen) } };
    }
    return item;
  });
};

/**
 * PostHog's properties (`$…`, and `token`, which ingestion needs) stay,
 * except those that can hold page text; its addresses become the screen
 * on show or a route template; errors and frames are scrubbed. Every
 * other property, ours, goes through `sanitizeProperties`.
 */
const scrubProperties = (
  properties: Readonly<Record<string, unknown>>,
  screen: string | null,
): Record<string, unknown> => {
  const own: Record<string, unknown> = {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (droppedPostHogKeys.has(key)) {
      continue;
    }
    if (key === "token" || key === "distinct_id") {
      out[key] = value;
    } else if (isUrlProperty(key)) {
      if (typeof value === "string") {
        out[key] = currentPageKeys.has(key) && screen !== null ? screen : sanitizeUrlOrPath(value);
      }
    } else if (key === "$exception_list" && Array.isArray(value)) {
      out[key] = value.map(scrubException);
    } else if (key === "$snapshot_data") {
      out[key] = scrubSnapshotData(value, screen);
    } else if (key.startsWith("$exception_") && typeof value === "string") {
      out[key] = sanitizeErrorMessage(value);
    } else if (key.startsWith("$exception_") && Array.isArray(value)) {
      out[key] = value.map((item: unknown) =>
        typeof item === "string" ? sanitizeErrorMessage(item) : item,
      );
    } else if ((key === "$set" || key === "$set_once") && isRecord(value)) {
      out[key] = scrubProperties(value, screen);
    } else if (key.startsWith("$")) {
      out[key] = value;
    } else {
      own[key] = value;
    }
  }
  return { ...sanitizeProperties(own), ...out };
};

/** PostHog's `before_send`: every event, before it leaves the window. */
export const scrubPostHogEvent = (
  event: CaptureResult | null,
  screen: string | null,
): CaptureResult | null => {
  if (event === null) {
    return null;
  }
  return {
    ...event,
    properties: scrubProperties(event.properties, screen),
    ...(event.$set === undefined ? {} : { $set: scrubProperties(event.$set, screen) }),
    ...(event.$set_once === undefined
      ? {}
      : { $set_once: scrubProperties(event.$set_once, screen) }),
  };
};

/** PostHog's options for the window: see the top of this file. */
export const postHogOptions = (
  ingestUrl: string,
  hooks: {
    readonly beforeSend: (event: CaptureResult | null) => CaptureResult | null;
    /** The route template on show, which stands in for the window's `file://` address. */
    readonly currentScreen: () => string | null;
  },
): Partial<PostHogConfig> => ({
  api_host: ingestUrl,
  // Nothing kept between runs: Settings › General's choice lives in the main
  // process's `telemetry.json`, and a stored identity or workspace group
  // would outlive a sign-out or an account switch made while it was off.
  persistence: "memory",
  disable_external_dependency_loading: true,
  person_profiles: "identified_only",
  autocapture: false,
  capture_pageview: false,
  capture_pageleave: false,
  rageclick: false,
  capture_dead_clicks: false,
  capture_heatmaps: false,
  capture_performance: false,
  mask_all_text: true,
  mask_all_element_attributes: true,
  // Both off, so PostHog never keeps the window's `file://` address as the
  // person's first page: it would go out in `/flags` requests, which
  // `before_send` does not see.
  save_referrer: false,
  save_campaign_params: false,
  // Only `startSessionRecording`, below, turns it on.
  disable_session_recording: true,
  enable_recording_console_log: false,
  disable_surveys: true,
  disable_product_tours: true,
  disable_conversations: true,
  disable_web_experiments: true,
  capture_exceptions: {
    capture_unhandled_errors: true,
    capture_unhandled_rejections: true,
    capture_console_errors: false,
  },
  session_recording: {
    maskAllInputs: true,
    maskTextSelector: "*",
    maskAttributeFn: maskAttribute,
    blockClass: noCaptureClass,
    recordCrossOriginIframes: false,
    recordHeaders: false,
    recordBody: false,
    collectFonts: false,
    captureJsonLd: false,
    maskCapturedNetworkRequestFn: () => null,
  },
  // The address PostHog records anywhere (replay's `$url_changed` and URL
  // triggers included): the screen, never the window's `file://` path.
  get_current_url: (url) => hooks.currentScreen() ?? sanitizeUrlOrPath(url),
  before_send: hooks.beforeSend,
});

/** The workspace roles events may carry, from `@zeke/shared/analyticsEvents`. */
const knownRoles: ReadonlySet<string> = new Set(["owner", "admin", "member", "guest"]);

/** Where the window is when PostHog is plugged in or turned on: `analyticsClient.ts`'s last word. */
export interface AnalyticsWhereabouts {
  readonly identity: AnalyticsIdentity | null;
  readonly screen: string | null;
}

/** Events kept while a newly signed-in account's choice is not known yet. */
const maxHeldEvents = 25;

/**
 * Follows the main process's `TelemetryView` with one PostHog instance:
 * starts it the first time diagnostics are on, opts in and out as the
 * switch moves, records replay only while its own switch is on too, and keeps identity per account:
 * a different person, or none, resets PostHog first, so two accounts on
 * one computer never share a profile. Switched off, it remembers who is
 * signed in and where, so turning it back on never speaks for whoever was
 * signed in before.
 *
 * The view speaks for one account (`accountId`). While another is on
 * screen, its choice is not known yet: nothing goes out and nothing is
 * recorded, and our own events wait for the view that says yes or no.
 */
export const createPostHogAnalytics = (
  instance: PostHogLike,
  build: { readonly token: string },
) => {
  let started = false;
  let enabled = false;
  /** Who is signed in now, kept while switched off too. */
  let identity: AnalyticsIdentity | null = null;
  /** Who PostHog last heard of; `reset` forgets them. */
  let told: AnalyticsIdentity | null = null;
  let screen: string | null = null;
  /** The screen last sent as `screen_viewed`, so plugging in again sends no duplicate. */
  let sentScreen: string | null = null;
  let baseProperties: Readonly<Record<string, string>> = {};
  /** The account the main process's last view speaks for. */
  let consentAccountId: string | null = null;
  let replayWanted = false;
  let recording = false;
  let held: Array<readonly [event: string, properties: Record<string, unknown>]> = [];

  const isSettled = () => identity === null || identity.userId === consentAccountId;
  const isActive = () => started && enabled && isSettled();
  const isReplayMatched = () => (identity?.userId ?? null) === consentAccountId;

  const syncRecording = () => {
    const wanted = isActive() && replayWanted && isReplayMatched();
    if (wanted === recording) {
      return;
    }
    recording = wanted;
    if (wanted) {
      instance.startSessionRecording();
    } else {
      instance.stopSessionRecording();
    }
  };

  /** `reset` clears super properties too: the platform, version and environment go back at once. */
  const forgetPerson = () => {
    if (recording) {
      recording = false;
      instance.stopSessionRecording();
    }
    instance.reset();
    instance.register(baseProperties);
    told = null;
  };

  const tell = (next: AnalyticsIdentity | null) => {
    if (told !== null && (next === null || next.userId !== told.userId)) {
      forgetPerson();
    }
    if (next === null) {
      return;
    }
    if (told === null) {
      instance.identify(next.userId);
    }
    if (next.workspaceId !== null) {
      instance.group(analyticsWorkspaceGroupType, next.workspaceId);
    } else if (told !== null && told.workspaceId !== null) {
      // Out of every workspace: later events join none.
      instance.resetGroups();
    }
    if (next.workspaceRole !== undefined && knownRoles.has(next.workspaceRole)) {
      instance.register({ workspace_role: next.workspaceRole });
    } else {
      instance.unregister("workspace_role");
    }
    told = next;
  };

  const sendScreen = () => {
    if (isActive() && screen !== null && screen !== sentScreen) {
      sentScreen = screen;
      instance.capture("screen_viewed", { screen });
    }
  };

  const client: AnalyticsClient = {
    identify: (next) => {
      if (next?.userId !== identity?.userId) {
        held = [];
      }
      identity = next;
      if (isActive()) {
        tell(next);
      }
      syncRecording();
    },
    screen: (path) => {
      screen = sanitizeUrlOrPath(path);
      sendScreen();
    },
    capture: (event, properties) => {
      if (isActive()) {
        instance.capture(event, sanitizeProperties(properties));
      } else if (started && enabled && held.length < maxHeldEvents) {
        held.push([event, sanitizeProperties(properties)]);
      }
    },
    captureException: (error) => {
      if (isActive()) {
        instance.captureException(error);
      }
    },
  };

  /**
   * Applies the main process's view, with the window's current identity
   * and screen; returns whether the client should be plugged in.
   */
  const follow = (view: TelemetryViewEncoded, now: AnalyticsWhereabouts): boolean => {
    if (now.identity?.userId !== identity?.userId) {
      // What waited was another person's.
      held = [];
    }
    identity = now.identity;
    if (now.screen !== null) {
      screen = sanitizeUrlOrPath(now.screen);
    }
    consentAccountId = view.accountId;
    replayWanted = view.sessionReplayEnabled;
    const usable = build.token !== "" && view.available && view.ingestUrl !== null;
    const on = usable && view.enabled;
    if (!started) {
      if (!on || view.ingestUrl === null) {
        return false;
      }
      instance.init(
        build.token,
        postHogOptions(view.ingestUrl, {
          // What PostHog catches by itself, such as an uncaught error, is dropped, not held.
          beforeSend: (event) => (isSettled() ? scrubPostHogEvent(event, screen) : null),
          currentScreen: () => screen,
        }),
      );
      baseProperties = {
        platform: platformOfWindow(),
        app_version: view.appVersion,
        environment: import.meta.env.DEV ? "development" : "production",
      };
      instance.register(baseProperties);
      started = true;
    }
    if (on && !enabled) {
      // Someone else signed in (or out) while this was off: forget the last
      // person before opting in, so nothing goes out under their id.
      if (told !== null && (identity === null || identity.userId !== told.userId)) {
        forgetPerson();
      }
      enabled = true;
      // The main process already records `telemetry_preference_changed`.
      instance.opt_in_capturing({ captureEventName: false });
    } else if (!on && enabled) {
      enabled = false;
      sentScreen = null;
      // Before opting out, so nothing is recorded in between.
      syncRecording();
      instance.opt_out_capturing();
    }
    if (isActive()) {
      if (told !== identity) {
        tell(identity);
      }
      for (const [event, properties] of held) {
        instance.capture(event, properties);
      }
      held = [];
      sendScreen();
    } else if (!on) {
      held = [];
    }
    syncRecording();
    return enabled;
  };

  return { client, follow };
};

/** From Chromium's user agent: `Macintosh`, `Windows NT` or `X11; Linux`. */
const platformOfWindow = () => {
  const agent = navigator.userAgent;
  return /\bMac/i.test(agent)
    ? "desktop-mac"
    : /\bWindows\b/i.test(agent)
      ? "desktop-win"
      : "desktop-linux";
};
