import type { TelemetryViewEncoded } from "@zeke/shared";
import type { CaptureResult, PostHogConfig } from "posthog-js/dist/module.no-external";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPostHogAnalytics,
  maskAttribute,
  type PostHogLike,
  postHogOptions,
  scrubPostHogEvent,
} from "../src/renderer/lib/analytics.ts";
import {
  analyticsCapture,
  analyticsIdentify,
  analyticsScreen,
  analyticsWhereabouts,
  setAnalyticsClient,
  type AnalyticsClient,
  type AnalyticsIdentity,
} from "../src/renderer/lib/analyticsClient.ts";
import { noCaptureClass } from "../src/renderer/lib/noCapture.ts";
import { loadAnalyticsWhenEnabled } from "../src/renderer/lib/loadAnalytics.ts";
import {
  type AnalyticsSessionFacts,
  conversationKindOfChannel,
  screenPathFor,
  noAnalyticsSessionMemory,
  sessionEventsBetween,
} from "../src/renderer/lib/useAnalyticsReports.ts";

const ingestUrl = "https://work.zeke.so/ingest";
const token = "phc_testproject123";

/** The main process's view: diagnostics on for `accountId`, and no session replay, as at first. */
const view = (overrides: Partial<TelemetryViewEncoded>): TelemetryViewEncoded => ({
  _tag: "TelemetryView",
  available: true,
  enabled: true,
  sessionReplayEnabled: false,
  accountId: null,
  ingestUrl,
  appVersion: "1.2.3",
  notice: null,
  ...overrides,
});

/** A PostHog that records each call by name, in order. */
const fakePostHog = () => {
  const calls: Array<{ name: string; args: ReadonlyArray<unknown> }> = [];
  const record =
    (name: string) =>
    (...args: ReadonlyArray<unknown>) => {
      calls.push({ name, args });
      return undefined;
    };
  const instance: PostHogLike = {
    init: record("init"),
    opt_in_capturing: record("opt_in_capturing"),
    opt_out_capturing: record("opt_out_capturing"),
    startSessionRecording: record("startSessionRecording"),
    stopSessionRecording: record("stopSessionRecording"),
    identify: record("identify"),
    group: record("group"),
    resetGroups: record("resetGroups"),
    reset: record("reset"),
    register: record("register"),
    unregister: record("unregister"),
    capture: record("capture"),
    captureException: record("captureException"),
  };
  const names = () => calls.map((call) => call.name);
  return { instance, calls, names };
};

const event = (
  properties: Record<string, unknown>,
  more: Partial<CaptureResult> = {},
): CaptureResult => ({ uuid: "u", event: "screen_viewed", properties, ...more });

/** The `before_send` PostHog was started with. */
const beforeSendOf = (options: unknown) => {
  const { before_send: beforeSend } = (options ?? {}) as Partial<PostHogConfig>;
  if (typeof beforeSend !== "function") {
    throw new Error("PostHog was started without a before_send.");
  }
  return beforeSend;
};

/** Nobody signed in, no screen yet. */
const nowhere = { identity: null, screen: null } as const;

const ada = { userId: "user-ada", workspaceId: "w-1", workspaceRole: "owner" } as const;
const bob = { userId: "user-bob", workspaceId: "w-9", workspaceRole: "member" } as const;

describe("PostHog's options in the window", () => {
  const options = postHogOptions(ingestUrl, {
    beforeSend: (captured) => captured,
    currentScreen: () => "/docs",
  });

  it("load nothing from anywhere and send only to the server's /ingest", () => {
    expect(options.api_host).toBe(ingestUrl);
    expect(options.disable_external_dependency_loading).toBe(true);
    // Nothing kept between runs: no identity or group outlives a sign-out or a switch.
    expect(options.persistence).toBe("memory");
    // Else the window's file:// address goes out as the person's first page in /flags.
    expect(options.save_referrer).toBe(false);
    expect(options.save_campaign_params).toBe(false);
    expect(options.disable_surveys).toBe(true);
    expect(options.disable_web_experiments).toBe(true);
  });

  it("capture no page text on their own: no autocapture, page views, clicks or heatmaps", () => {
    expect(options.autocapture).toBe(false);
    expect(options.capture_pageview).toBe(false);
    expect(options.capture_pageleave).toBe(false);
    expect(options.rageclick).toBe(false);
    expect(options.capture_dead_clicks).toBe(false);
    expect(options.capture_heatmaps).toBe(false);
    expect(options.capture_performance).toBe(false);
    expect(options.enable_recording_console_log).toBe(false);
  });

  it("mask every input, every text and risky attributes in replay, and record no network", () => {
    // Only `startSessionRecording` turns it on, once the person asks for it.
    expect(options.disable_session_recording).toBe(true);
    const replay = options.session_recording;
    expect(replay?.maskAllInputs).toBe(true);
    expect(replay?.maskTextSelector).toBe("*");
    expect(replay?.blockClass).toBe("ph-no-capture");
    expect(noCaptureClass).toBe("ph-no-capture");
    expect(replay?.recordCrossOriginIframes).toBe(false);
    expect(replay?.recordHeaders).toBe(false);
    expect(replay?.recordBody).toBe(false);
    expect(
      replay?.maskCapturedNetworkRequestFn?.({
        name: "https://work.zeke.so/api",
        entryType: "resource",
        startTime: 0,
        duration: 0,
      }),
    ).toBeNull();
    expect(replay?.maskAttributeFn).toBe(maskAttribute);
  });

  it("record the screen on show as the page's address, never the window's file path", () => {
    const fileUrl = "file:///Users/alice/Applications/Zeke.app/Contents/out/renderer/index.html";
    expect(options.get_current_url?.(fileUrl)).toBe("/docs");
    const unnamed = postHogOptions(ingestUrl, {
      beforeSend: (captured) => captured,
      currentScreen: () => null,
    });
    expect(unnamed.get_current_url?.(fileUrl)).toBe("/index.html");
  });

  it("capture uncaught errors and rejections, not console errors", () => {
    expect(options.capture_exceptions).toEqual({
      capture_unhandled_errors: true,
      capture_unhandled_rejections: true,
      capture_console_errors: false,
    });
  });

  it("mask attributes that can name a person or a file, and keep layout ones", () => {
    expect(maskAttribute("class", "flex")).toBe("flex");
    expect(maskAttribute("data-state", "open")).toBe("open");
    for (const name of ["title", "alt", "aria-label", "href", "src", "placeholder", "value"]) {
      expect(maskAttribute(name, "Ada Lovelace")).toBe("*");
    }
  });
});

describe("before_send", () => {
  it("puts the screen on show in place of the window's file address", () => {
    const scrubbed = scrubPostHogEvent(
      event({
        $current_url: "file:///Users/ada/Applications/Zeke.app/Contents/out/renderer/index.html",
        $pathname: "/Users/ada/Applications/Zeke.app/Contents/out/renderer/index.html",
        $referrer: "file:///Users/ada/x.html?token=abc",
        $session_entry_url: "file:///Users/ada/Applications/Zeke.app/index.html#x",
        token,
        distinct_id: "user-1",
        $session_id: "s-1",
      }),
      "/settings/general",
    );
    expect(scrubbed?.properties).toMatchObject({
      $current_url: "/settings/general",
      $pathname: "/settings/general",
      $referrer: "/x.html",
      $session_entry_url: "/index.html",
      token,
      distinct_id: "user-1",
      $session_id: "s-1",
    });
    expect(JSON.stringify(scrubbed)).not.toContain("ada");
  });

  it("drops our properties that may hold text, and page text PostHog collected", () => {
    const scrubbed = scrubPostHogEvent(
      event({
        screen: "/channel",
        channel_name: "secret-plans",
        email: "ada@example.com",
        message: "hello",
        count: 3,
        $el_text: "Send to Ada",
        $elements_chain: "button:text=Send",
        title: "Zeke — #secret-plans",
      }),
      null,
    );
    expect(scrubbed?.properties).toEqual({ screen: "/channel", count: 3 });
  });

  it("scrubs exceptions and leaves no source line", () => {
    const scrubbed = scrubPostHogEvent(
      event(
        {
          $exception_list: [
            {
              type: "TypeError",
              value: "Cannot read ada@example.com's /Users/ada/notes.txt",
              stacktrace: {
                type: "raw",
                frames: [
                  {
                    filename: "file:///Users/ada/Zeke.app/out/renderer/assets/index-abc.js",
                    function: "render",
                    lineno: 1,
                    colno: 2,
                    context_line: "const secret = 'ada'",
                    pre_context: ["a"],
                    post_context: ["b"],
                    chunk_id: "chunk-1",
                  },
                ],
              },
            },
          ],
          $exception_message: "ada@example.com",
        },
        { event: "$exception" },
      ),
      "/channel",
    );
    const text = JSON.stringify(scrubbed);
    expect(text).not.toContain("ada@example.com");
    expect(text).not.toContain("/Users/ada");
    expect(text).not.toContain("context");
    expect(text).toContain("chunk-1");
    expect(text).toContain("index-abc.js");
  });

  it("puts the screen in a replay's page address and leaves the rest to the recorder", () => {
    const snapshot = [
      { type: 4, data: { href: "file:///Users/ada/Zeke.app/index.html", width: 1, height: 2 } },
      { type: 3, data: { source: 0, texts: [{ value: "***" }] } },
    ];
    const scrubbed = scrubPostHogEvent(
      event({ $snapshot_data: snapshot, $session_id: "s" }, { event: "$snapshot" }),
      "/docs",
    );
    expect(scrubbed?.properties["$snapshot_data"]).toEqual([
      { type: 4, data: { href: "/docs", width: 1, height: 2 } },
      snapshot[1],
    ]);
  });

  it("puts the screen in a replay's custom events' addresses ($url_changed)", () => {
    const snapshot = [
      {
        type: 5,
        data: {
          tag: "$url_changed",
          payload: {
            href: "file:///Users/alice/Applications/Zeke.app/Contents/Resources/app.asar/out/renderer/index.html",
          },
        },
      },
      {
        type: 5,
        data: {
          tag: "$pageview",
          payload: "file:///Users/alice/Applications/Zeke.app/index.html",
        },
      },
      {
        type: 5,
        data: {
          tag: "$session_options",
          payload: { sessionRecordingOptions: { blockClass: "ph-no-capture" }, activePlugins: [] },
        },
      },
    ];
    const scrubbed = scrubPostHogEvent(
      event({ $snapshot_data: snapshot, $session_id: "s" }, { event: "$snapshot" }),
      "/channel",
    );
    expect(JSON.stringify(scrubbed)).not.toContain("alice");
    expect(scrubbed?.properties["$snapshot_data"]).toEqual([
      { type: 5, data: { tag: "$url_changed", payload: { href: "/channel" } } },
      { type: 5, data: { tag: "$pageview", payload: "/channel" } },
      snapshot[2],
    ]);
    const unnamed = scrubPostHogEvent(
      event({ $snapshot_data: snapshot.slice(0, 1) }, { event: "$snapshot" }),
      null,
    );
    expect(JSON.stringify(unnamed)).not.toContain("alice");
  });

  it("scrubs person properties too", () => {
    const scrubbed = scrubPostHogEvent(
      event(
        {},
        { $set: { email: "ada@example.com", $initial_current_url: "file:///Users/ada/a.html" } },
      ),
      null,
    );
    expect(scrubbed?.$set).toEqual({ $initial_current_url: "/a.html" });
  });
});

describe("The window's PostHog", () => {
  it("never starts in a build without a token", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token: "" });
    expect(analytics.follow(view({}), nowhere)).toBe(false);
    expect(posthog.calls).toEqual([]);
  });

  it("never starts when the build has no telemetry or the person turned it off", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    expect(analytics.follow(view({ available: false, ingestUrl: null }), nowhere)).toBe(false);
    expect(analytics.follow(view({ enabled: false }), nowhere)).toBe(false);
    analytics.client.capture("app_opened", { cold_start: true });
    expect(posthog.calls).toEqual([]);
  });

  it("starts with the token and the window's options, then opts in, and records nothing", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    expect(analytics.follow(view({}), nowhere)).toBe(true);
    expect(posthog.names()).toEqual(["init", "register", "opt_in_capturing"]);
    const [initToken, options] = posthog.calls[0]?.args ?? [];
    expect(initToken).toBe(token);
    expect(options).toMatchObject({
      api_host: ingestUrl,
      disable_external_dependency_loading: true,
      autocapture: false,
      session_recording: { maskAllInputs: true, maskTextSelector: "*" },
    });
    expect(posthog.calls[1]?.args[0]).toMatchObject({ app_version: "1.2.3" });
    // The main process records `telemetry_preference_changed`; PostHog's `$opt_in` would repeat it.
    expect(posthog.calls[2]?.args).toEqual([{ captureEventName: false }]);
  });

  it("identifies by opaque ids, and resets between two people, keeping the base properties", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    analytics.follow(view({}), nowhere);
    const baseProperties = posthog.calls[1]?.args[0];
    expect(baseProperties).toMatchObject({ app_version: "1.2.3" });
    expect(Object.keys(baseProperties ?? {}).toSorted()).toEqual([
      "app_version",
      "environment",
      "platform",
    ]);
    posthog.calls.length = 0;

    /** The main process learns who is on screen a moment after the window does. */
    const signIn = (identity: AnalyticsIdentity) => {
      analytics.client.identify(identity);
      analytics.follow(view({ accountId: identity.userId }), { identity, screen: null });
    };
    signIn({ userId: "user-ada", workspaceId: "w-1", workspaceRole: "owner" });
    signIn({ userId: "user-ada", workspaceId: "w-2", workspaceRole: "member" });
    signIn({ userId: "user-bob", workspaceId: "w-3" });
    analytics.client.identify(null);
    expect(posthog.calls).toEqual([
      { name: "identify", args: ["user-ada"] },
      { name: "group", args: ["workspace", "w-1"] },
      { name: "register", args: [{ workspace_role: "owner" }] },
      { name: "group", args: ["workspace", "w-2"] },
      { name: "register", args: [{ workspace_role: "member" }] },
      { name: "reset", args: [] },
      { name: "register", args: [baseProperties] },
      { name: "identify", args: ["user-bob"] },
      { name: "group", args: ["workspace", "w-3"] },
      { name: "unregister", args: ["workspace_role"] },
      { name: "reset", args: [] },
      { name: "register", args: [baseProperties] },
    ]);
  });

  it("stops at once when turned off, and picks up the person when turned back on", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    const signedIn = { identity: { userId: "user-ada", workspaceId: null }, screen: null };
    const adaView = view({ accountId: "user-ada" });
    analytics.follow({ ...adaView, sessionReplayEnabled: true }, signedIn);
    posthog.calls.length = 0;

    expect(analytics.follow({ ...adaView, enabled: false }, signedIn)).toBe(false);
    analytics.client.capture("app_opened", { cold_start: true });
    analytics.client.screen("/channel");
    analytics.client.captureException(new Error("boom"));
    expect(posthog.names()).toEqual(["stopSessionRecording", "opt_out_capturing"]);
    posthog.calls.length = 0;

    expect(analytics.follow(adaView, signedIn)).toBe(true);
    // Still the same person in PostHog's memory: no reset, no second identify;
    // no replay, which went with diagnostics; and the screen they reached while it was off.
    expect(posthog.calls).toEqual([
      { name: "opt_in_capturing", args: [{ captureEventName: false }] },
      { name: "capture", args: ["screen_viewed", { screen: "/channel" }] },
    ]);
  });

  it("leaves the workspace group when out of every workspace", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    analytics.follow(view({ accountId: ada.userId }), { identity: ada, screen: null });
    posthog.calls.length = 0;
    analytics.client.identify({ userId: "user-ada", workspaceId: null });
    expect(posthog.names()).toEqual(["resetGroups", "unregister"]);
  });

  it("never speaks for the last person when turned back on after a switch made while off", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    analytics.follow(view({ accountId: ada.userId }), { identity: ada, screen: "/channel" });
    analytics.follow(view({ enabled: false, accountId: ada.userId }), {
      identity: ada,
      screen: "/channel",
    });
    posthog.calls.length = 0;

    // Ada signs out and Bob signs in while diagnostics are off.
    expect(
      analytics.follow(view({ accountId: bob.userId }), { identity: bob, screen: "/docs" }),
    ).toBe(true);
    const names = posthog.names();
    // Ada is forgotten before anything is opted in or sent.
    expect(names.indexOf("reset")).toBe(0);
    expect(names.indexOf("reset")).toBeLessThan(names.indexOf("opt_in_capturing"));
    expect(posthog.calls[1]).toEqual({ name: "register", args: [expect.any(Object)] });
    expect(posthog.calls.find((call) => call.name === "opt_in_capturing")?.args).toEqual([
      { captureEventName: false },
    ]);
    expect(posthog.calls.filter((call) => call.name === "identify")).toEqual([
      { name: "identify", args: ["user-bob"] },
    ]);
    expect(JSON.stringify(posthog.calls)).not.toContain("user-ada");
    expect(JSON.stringify(posthog.calls)).not.toContain("w-1");
    expect(posthog.calls.filter((call) => call.name === "capture")).toEqual([
      { name: "capture", args: ["screen_viewed", { screen: "/docs" }] },
    ]);
  });

  it("forgets whoever signed out while off, and identifies nobody", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    const adaView = view({ accountId: ada.userId });
    analytics.follow(adaView, { identity: ada, screen: null });
    analytics.follow({ ...adaView, enabled: false }, { identity: ada, screen: null });
    posthog.calls.length = 0;
    analytics.follow(view({ enabled: true }), nowhere);
    expect(posthog.names()).toEqual(["reset", "register", "opt_in_capturing"]);
  });

  it("records replay only while the person asks for it and diagnostics are on", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    const adaView = view({ accountId: ada.userId });
    const adaHere = { identity: ada, screen: null };
    analytics.follow(adaView, adaHere);
    expect(posthog.names()).not.toContain("startSessionRecording");
    posthog.calls.length = 0;

    analytics.follow({ ...adaView, sessionReplayEnabled: true }, adaHere);
    analytics.follow({ ...adaView, sessionReplayEnabled: true }, adaHere);
    expect(posthog.names()).toEqual(["startSessionRecording"]);
    analytics.follow(adaView, adaHere);
    expect(posthog.names()).toEqual(["startSessionRecording", "stopSessionRecording"]);
  });

  it("sends and records nothing for an account whose choice is not known yet", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    const replay = { sessionReplayEnabled: true };
    analytics.follow(view({ accountId: ada.userId, ...replay }), { identity: ada, screen: null });
    const beforeSend = beforeSendOf(posthog.calls[0]?.args[1]);
    expect(beforeSend(event({ screen: "/docs" }))).not.toBeNull();
    posthog.calls.length = 0;

    // Bob is on screen; the main process still speaks for Ada.
    analytics.client.identify(bob);
    analytics.client.capture("user_signed_in", { method: "google" });
    analytics.client.captureException(new Error("boom"));
    expect(posthog.names()).toEqual(["stopSessionRecording"]);
    // What PostHog catches by itself is dropped too.
    expect(beforeSend(event({ screen: "/docs" }))).toBeNull();

    analytics.follow(view({ accountId: bob.userId, ...replay }), { identity: bob, screen: null });
    expect(posthog.names().slice(1)).toEqual([
      "reset",
      "register",
      "identify",
      "group",
      "register",
      "capture",
      "startSessionRecording",
    ]);
    expect(JSON.stringify(posthog.calls)).not.toContain(ada.userId);
  });

  it("drops what waited for an account that turns out to have opted out", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    analytics.follow(view({ accountId: ada.userId }), { identity: ada, screen: null });
    posthog.calls.length = 0;
    analytics.client.identify(bob);
    analytics.client.capture("user_signed_in", { method: "google" });
    const bobHere = { identity: bob, screen: null };
    expect(analytics.follow(view({ enabled: false, accountId: bob.userId }), bobHere)).toBe(false);
    expect(posthog.names()).toEqual(["opt_out_capturing"]);
    analytics.follow(view({ accountId: bob.userId }), bobHere);
    expect(posthog.names()).not.toContain("capture");
  });

  it("never sends one account's waiting events as the next one's", () => {
    const { instance, names } = fakePostHog();
    const analytics = createPostHogAnalytics(instance, { token });
    analytics.follow(view({ accountId: ada.userId }), { identity: ada, screen: null });
    analytics.client.identify(bob);
    analytics.client.capture("app_opened", { cold_start: false });
    // The view that arrives finds Ada back on screen, before `identify` said so.
    analytics.follow(view({ accountId: ada.userId }), { identity: ada, screen: null });
    expect(names()).not.toContain("capture");
  });

  it("stops replay before reset on sign-out and waits for the account on cold launch", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    // Cold launch: main reports Ada's replay choice before workspaces load (`identity: null`).
    analytics.follow(view({ accountId: ada.userId, sessionReplayEnabled: true }), nowhere);
    expect(posthog.names()).not.toContain("startSessionRecording");

    // Once Ada's session loads, replay starts.
    analytics.client.identify(ada);
    expect(posthog.names()).toContain("startSessionRecording");

    // Sign-out arrives in the window before main's updated telemetry view.
    posthog.calls.length = 0;
    analytics.client.identify(null);
    expect(posthog.names()).toEqual(["stopSessionRecording", "reset", "register"]);
  });

  it("captures screens as route templates and events scrubbed", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    analytics.follow(view({}), nowhere);
    posthog.calls.length = 0;
    analytics.client.screen("/workspaces/0f8fad5b-d9cb-469f-a165-70867728950e/channel");
    analytics.client.capture("doc_opened", {
      doc_kind: "doc",
      ...({ doc_title: "Plans" } as object),
    });
    expect(posthog.calls).toEqual([
      { name: "capture", args: ["screen_viewed", { screen: "/workspaces/:id/channel" }] },
      { name: "capture", args: ["doc_opened", { doc_kind: "doc" }] },
    ]);
  });
});

describe("The window's analytics calls", () => {
  afterEach(() => {
    setAnalyticsClient(null);
    analyticsIdentify(null);
  });

  it("send one screen_viewed per screen, however often PostHog is plugged in", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    analyticsScreen("/home");
    // What `startAnalytics.ts` does on every view the main process sends.
    const follow = () =>
      setAnalyticsClient(
        analytics.follow(view({}), analyticsWhereabouts()) ? analytics.client : null,
      );
    follow();
    follow();
    follow();
    analyticsScreen("/home");
    analytics.client.screen("/home");
    const screens = () => posthog.calls.filter((call) => call.name === "capture");
    expect(screens()).toEqual([{ name: "capture", args: ["screen_viewed", { screen: "/home" }] }]);
    analyticsScreen("/docs");
    expect(screens()).toHaveLength(2);
  });

  it("turned back on after an account switch, never identify the last account", () => {
    const posthog = fakePostHog();
    const analytics = createPostHogAnalytics(posthog.instance, { token });
    const follow = (enabled: boolean, accountId: string) =>
      setAnalyticsClient(
        analytics.follow(view({ enabled, accountId }), analyticsWhereabouts())
          ? analytics.client
          : null,
      );
    analyticsIdentify(ada);
    follow(true, ada.userId);
    follow(false, ada.userId);
    posthog.calls.length = 0;
    analyticsIdentify(bob);
    follow(true, bob.userId);
    expect(JSON.stringify(posthog.calls)).not.toContain("user-ada");
    expect(posthog.calls.filter((call) => call.name === "identify")).toEqual([
      { name: "identify", args: ["user-bob"] },
    ]);
    expect(posthog.names().indexOf("reset")).toBeLessThan(
      posthog.names().indexOf("opt_in_capturing"),
    );
  });

  it("load PostHog only once diagnostics are on", async () => {
    let listener: ((next: TelemetryViewEncoded) => void) | undefined;
    let unsubscribed = 0;
    let loads = 0;
    loadAnalyticsWhenEnabled(
      {
        getTelemetry: () => Promise.resolve(view({ enabled: false })),
        onTelemetryChanged: (next) => {
          listener = next;
          return () => {
            unsubscribed += 1;
          };
        },
      },
      () => {
        loads += 1;
      },
    );
    await Promise.resolve();
    expect(loads).toBe(0);
    listener?.(view({ available: false, enabled: true }));
    expect(loads).toBe(0);
    listener?.(view({ enabled: true }));
    listener?.(view({ enabled: true }));
    expect(loads).toBe(1);
    expect(unsubscribed).toBe(1);
  });

  it("do nothing without a client, and catch a late client up", () => {
    analyticsIdentify({ userId: "user-ada", workspaceId: "w-1" });
    analyticsScreen("/docs");
    analyticsCapture("app_opened", { cold_start: true });
    const heard: Array<unknown> = [];
    const client: AnalyticsClient = {
      identify: (identity) => heard.push(["identify", identity]),
      screen: (path) => heard.push(["screen", path]),
      capture: (name) => heard.push(["capture", name]),
      captureException: () => heard.push(["exception"]),
    };
    setAnalyticsClient(client);
    expect(heard).toEqual([
      ["identify", { userId: "user-ada", workspaceId: "w-1" }],
      ["screen", "/docs"],
    ]);
  });

  it("name screens by kind, never by what is on them", () => {
    const base = { settingsSection: undefined, onboarding: false, place: "home" } as const;
    expect(screenPathFor({ ...base, page: "channel" })).toBe("/channel");
    expect(screenPathFor({ ...base, page: "channel", place: "dms" })).toBe("/dm");
    expect(screenPathFor({ ...base, page: "pick-conversation", place: "dms" })).toBe("/dms");
    expect(screenPathFor({ ...base, page: "studio" })).toBe("/studio");
    expect(screenPathFor({ ...base, page: "docs", onboarding: true })).toBe("/onboarding");
    expect(screenPathFor({ ...base, page: "docs", settingsSection: "general" })).toBe(
      "/settings/general",
    );
  });
});

const facts = (change: Partial<AnalyticsSessionFacts>): AnalyticsSessionFacts => ({
  ready: true,
  accountId: "user-ada",
  workspaceId: "w-1",
  accountIds: ["user-ada"],
  signingIn: false,
  workspaceCount: 2,
  ...change,
});

const names = (events: {
  readonly before: ReadonlyArray<{ readonly name: string }>;
  readonly after: ReadonlyArray<{ readonly name: string }>;
}) => [
  ...events.before.map((sent) => `before:${sent.name}`),
  ...events.after.map((sent) => `after:${sent.name}`),
];

/** What the window remembers after being in `lastWorkspaceId`. */
const after = (lastWorkspaceId: string | null) => ({
  ...noAnalyticsSessionMemory,
  lastWorkspaceId,
});

describe("The window's session events", () => {
  it("say nothing while loading or at start-up", () => {
    expect(names(sessionEventsBetween(undefined, facts({}), noAnalyticsSessionMemory))).toEqual([]);
    expect(
      names(
        sessionEventsBetween(
          facts({ ready: false, accountId: null, accountIds: [] }),
          facts({}),
          noAnalyticsSessionMemory,
        ),
      ),
    ).toEqual([]);
  });

  it("record a sign-in, a switch and a sign-out like the phone does", () => {
    const signedOut = facts({ accountId: null, workspaceId: null, accountIds: [] });
    expect(
      sessionEventsBetween({ ...signedOut, signingIn: true }, facts({}), noAnalyticsSessionMemory)
        .after,
    ).toEqual([{ name: "user_signed_in", properties: { method: "google" } }]);

    const both = facts({ accountIds: ["user-ada", "user-bob"] });
    expect(
      sessionEventsBetween(
        both,
        { ...both, accountId: "user-bob", workspaceId: "w-9" },
        after("w-1"),
      ).after,
    ).toEqual([{ name: "account_switched", properties: { account_count: 2 } }]);

    // Ada signs out; Bob, already signed in, is shown: a sign-out, not a switch.
    const out = sessionEventsBetween(
      both,
      facts({ accountId: "user-bob", workspaceId: "w-9", accountIds: ["user-bob"] }),
      after("w-1"),
    );
    expect(names(out)).toEqual(["before:user_signed_out"]);
    expect(names(sessionEventsBetween(facts({}), signedOut, after("w-1")))).toEqual([
      "before:user_signed_out",
    ]);
  });

  it("record a sign-in whose account is listed a moment before it is shown", () => {
    const signedOut = facts({ accountId: null, workspaceId: null, accountIds: [] });
    // The accounts list names Ada first, with no sign-in under way any more…
    const listed = sessionEventsBetween(
      { ...signedOut, signingIn: true },
      { ...signedOut, accountIds: ["user-ada"] },
      noAnalyticsSessionMemory,
    );
    expect(names(listed)).toEqual([]);
    // …then the workspaces make her the active account.
    const shown = sessionEventsBetween(
      { ...signedOut, accountIds: ["user-ada"] },
      facts({}),
      listed.memory,
    );
    expect(names(shown)).toEqual(["after:user_signed_in"]);
    expect(shown.memory.freshAccountIds).toEqual([]);
    // Bob signs in beside her and is shown at once.
    const beside = sessionEventsBetween(
      facts({}),
      facts({ accountId: "user-bob", accountIds: ["user-ada", "user-bob"] }),
      shown.memory,
    );
    expect(names(beside)).toEqual(["after:user_signed_in"]);
  });

  it("record a workspace switch, through no workspace too, and not across accounts", () => {
    const first = sessionEventsBetween(facts({}), facts({ workspaceId: null }), after("w-1"));
    expect(names(first)).toEqual([]);
    const second = sessionEventsBetween(
      facts({ workspaceId: null }),
      facts({ workspaceId: "w-2" }),
      first.memory,
    );
    expect(second.after).toEqual([
      { name: "workspace_switched", properties: { workspace_count: 2 } },
    ]);
    expect(names(sessionEventsBetween(facts({}), facts({}), after("w-1")))).toEqual([]);
  });

  it("name a conversation's kind", () => {
    expect(conversationKindOfChannel({ conversation: null })).toBe("channel");
    expect(conversationKindOfChannel({ conversation: { people: [1, 2] } })).toBe("dm");
    expect(conversationKindOfChannel({ conversation: { people: [1] } })).toBe("dm");
    expect(conversationKindOfChannel({ conversation: { people: [1, 2], slackPeople: [3] } })).toBe(
      "group-dm",
    );
  });
});
