// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AnalyticsChoices,
  type AnalyticsClient,
  type AnalyticsSession,
  analyticsScreenOf,
  conversationKindOf,
  createMobileAnalytics,
  noAnalyticsSession,
  postHogProjectTokenOf,
  resolveTelemetryConfig,
  sanitizedErrorOf,
  scrubEventProperties,
  type TelemetryConfig,
} from "../src/lib/analytics.ts";
import { resolveAppConfig } from "../src/lib/appConfig.ts";
import { ReportingErrorBoundary } from "../src/ui/ReportingErrorBoundary.ts";

const config: TelemetryConfig = {
  projectToken: "phc_testtoken",
  host: "https://work.zeke.so/ingest",
};

type Call = readonly [string, ...ReadonlyArray<unknown>];

/** A PostHog client that writes down what it was told. */
const fakeClient = () => {
  const calls: Array<Call> = [];
  const client: AnalyticsClient = {
    register: (properties) => calls.push(["register", properties]),
    capture: (event, properties) => calls.push(["capture", event, properties]),
    identify: (distinctId) => calls.push(["identify", distinctId]),
    group: (groupType, groupKey) => calls.push(["group", groupType, groupKey]),
    unregister: (property) => calls.push(["unregister", property]),
    reset: () => calls.push(["reset"]),
    optIn: () => calls.push(["optIn"]),
    optOut: () => calls.push(["optOut"]),
    startReplay: () => calls.push(["startReplay"]),
    stopReplay: () => calls.push(["stopReplay"]),
    captureException: (error, properties) =>
      calls.push(["captureException", error.name, error.message, error.stack, properties]),
  };
  return { client, calls };
};

const makeAnalytics = (...args: [TelemetryConfig | undefined] | []) => {
  const telemetry = args.length === 0 ? config : args[0];
  const { client, calls } = fakeClient();
  let made = 0;
  let mayCapture: (() => boolean) | undefined;
  const real = createMobileAnalytics({
    config: telemetry,
    createClient: (_config, mayCaptureNow) => {
      made += 1;
      mayCapture = mayCaptureNow;
      return client;
    },
    superProperties: { platform: "mobile-ios", environment: "production", app_version: "0.1.0" },
  });
  let now = noAnalyticsSession;
  let allowed: Omit<AnalyticsChoices, "accountId"> | undefined;
  const analytics = {
    available: real.available,
    track: real.track,
    captureException: real.captureException,
    /** The session changed; whoever is signed in has the phone's choice, unless `choices` differ. */
    sessionChanged: (next: AnalyticsSession, choices: Partial<AnalyticsChoices> = {}) => {
      now = next;
      if (allowed !== undefined) {
        real.sessionChanged(next, { accountId: next.accountId, ...allowed, ...choices });
      }
    },
    /** The choice is known: diagnostics on or off, and session replay, which starts off. */
    choose: (enabled: boolean, sessionReplay = false) => {
      allowed = { enabled, sessionReplay };
      real.sessionChanged(now, { accountId: now.accountId, ...allowed });
    },
  };
  const captured = () =>
    calls
      .filter(([kind]) => kind === "capture")
      .map(([, event, properties]) => [event, properties]);
  return { analytics, calls, captured, made: () => made, mayCapture: () => mayCapture?.() };
};

const session = (change: Partial<AnalyticsSession>): AnalyticsSession => ({
  ...noAnalyticsSession,
  ...change,
});

const adaId = "adaUser01";
const bramId = "bramUser02";
const acmeId = "7f1c2a9e-3b4d-4e5f-8a6b-1c2d3e4f5a6b";
const designId = "2d8b0c1a-5e3f-4a7b-9c9d-3e4f5a6b7c8d";

/** Where a development build sends, given `EXPO_PUBLIC_POSTHOG_INGEST_URL`. */
const development = (ingestUrl: string | undefined) =>
  resolveTelemetryConfig({
    build: "development",
    serverOrigin: "http://localhost:1337",
    projectToken: "phc_abc12345",
    ingestUrl,
  })?.host;

/** A component whose every render fails. */
const Failing = () => {
  throw new Error("boom");
};

describe("telemetry configuration", () => {
  it("accepts only a PostHog project token", () => {
    expect(postHogProjectTokenOf(" phc_abc12345 ")).toBe("phc_abc12345");
    for (const raw of [
      undefined,
      "",
      "   ",
      "phs_secret",
      "phx_personal",
      "phc_",
      "phc_short",
      "phc_a b c d e",
      "abc",
    ]) {
      expect(postHogProjectTokenOf(raw)).toBeUndefined();
    }
  });

  it("is off without a token, and sends an installed build through its server's proxy", () => {
    expect(
      resolveAppConfig({ scheme: "zeke-mobile", serverUrl: undefined }).telemetry,
    ).toBeUndefined();
    expect(
      resolveAppConfig({ scheme: "zeke-mobile", serverUrl: undefined, postHogToken: "phs_x" })
        .telemetry,
    ).toBeUndefined();
    expect(
      resolveAppConfig({
        scheme: "zeke-mobile",
        serverUrl: "https://evil.example",
        postHogToken: "phc_abc12345",
        postHogIngestUrl: "https://us.i.posthog.com",
      }).telemetry,
    ).toEqual({ projectToken: "phc_abc12345", host: "https://work.zeke.so/ingest" });
  });

  it("lets only a development build send elsewhere, to a valid origin", () => {
    expect(development(undefined)).toBe("http://localhost:1337/ingest");
    expect(development("https://us.i.posthog.com")).toBe("https://us.i.posthog.com");
    for (const bad of [
      "not a url",
      "http://192.168.1.5:1337",
      "https://a.example/path",
      "https://u:p@a.example",
    ]) {
      expect(development(bad)).toBe("http://localhost:1337/ingest");
    }
  });
});

describe("screen names", () => {
  it("names each screen by its kind, never by an id", () => {
    expect(analyticsScreenOf([])).toBe("/");
    expect(analyticsScreenOf(["(tabs)", "home"])).toBe("/home");
    expect(analyticsScreenOf(["(tabs)", "dms"])).toBe("/dms");
    expect(analyticsScreenOf(["(tabs)", "inbox"])).toBe("/inbox");
    expect(analyticsScreenOf(["(tabs)", "docs"])).toBe("/docs");
    expect(analyticsScreenOf(["channel", "[channelId]"])).toBe("/channel");
    expect(analyticsScreenOf(["channel", "[channelId]", "details"])).toBe("/channel/details");
    expect(analyticsScreenOf(["channel", "[channelId]", "thread", "[parentMessageId]"])).toBe(
      "/thread",
    );
    expect(analyticsScreenOf(["doc", "[docId]"])).toBe("/doc");
    expect(analyticsScreenOf(["space", "[spaceId]"])).toBe("/space");
    expect(analyticsScreenOf(["personal"])).toBe("/personal");
    expect(analyticsScreenOf(["shared-with-me"])).toBe("/shared-with-me");
    expect(analyticsScreenOf(["you"])).toBe("/you");
    // A raw id or an unknown route never leaves as it is.
    expect(analyticsScreenOf([acmeId])).toBe("/other");
    expect(analyticsScreenOf(["ada@acme.example"])).toBe("/other");
    expect(analyticsScreenOf(["(tabs)", acmeId])).toBe("/home");
  });

  it("names a conversation's kind", () => {
    expect(conversationKindOf("channel")).toBe("channel");
    expect(conversationKindOf("dm")).toBe("dm");
    expect(conversationKindOf("notes")).toBe("dm");
    expect(conversationKindOf("group")).toBe("group-dm");
    expect(conversationKindOf(undefined)).toBe("dm");
  });
});

describe("scrubbing", () => {
  it("drops text keys and the phone's name, keeping PostHog's metadata", () => {
    const scrubbed = scrubEventProperties("message_sent", {
      conversation_kind: "channel",
      text: "secret plans",
      user_email: "ada@acme.example",
      display_name: "Ada",
      $device_name: "Ada's iPhone",
      $ip: "203.0.113.7",
      $exception_steps: [{ $message: "typed hello" }],
      $lib: "posthog-react-native",
      $groups: { workspace: acmeId },
      $screen_name: `/workspaces/${acmeId}/channels/${designId}?q=1`,
    });
    expect(scrubbed).toEqual({
      conversation_kind: "channel",
      $lib: "posthog-react-native",
      $groups: { workspace: acmeId },
      $screen_name: "/workspaces/:id/channels/:id",
    });
  });

  it("drops autocaptured touches and leaves a replay's snapshot alone, but for the phone's name", () => {
    expect(scrubEventProperties("$autocapture", { $elements: ["Send"] })).toBeNull();
    const snapshot = { $snapshot_data: [{ type: 2 }], $session_id: "s" };
    expect(scrubEventProperties("$snapshot", snapshot)).toEqual(snapshot);
    expect(
      scrubEventProperties("$snapshot", {
        ...snapshot,
        $device_name: "Ada's iPhone",
        $ip: "203.0.113.7",
      }),
    ).toEqual(snapshot);
  });

  it("turns every address PostHog keeps into a route template", () => {
    const address = `https://work.zeke.so/workspaces/${acmeId}/doc/${designId}?q=ada@acme.example`;
    const scrubbed = scrubEventProperties("screen_viewed", {
      $current_url: address,
      $initial_current_url: address,
      $initial_pathname: `/workspaces/${acmeId}`,
      $initial_referrer: address,
      $session_entry_url: address,
    });
    expect(scrubbed).toEqual({
      $current_url: "https://work.zeke.so/workspaces/:id/doc/:id",
      $initial_current_url: "https://work.zeke.so/workspaces/:id/doc/:id",
      $initial_pathname: "/workspaces/:id",
      $initial_referrer: "https://work.zeke.so/workspaces/:id/doc/:id",
      $session_entry_url: "https://work.zeke.so/workspaces/:id/doc/:id",
    });
  });

  it("scrubs a frame's function name", () => {
    const scrubbed = scrubEventProperties("$exception", {
      $exception_list: [
        {
          type: "Error",
          value: "boom",
          stacktrace: {
            type: "raw",
            frames: [{ function: "open ada@acme.example", filename: "index.bundle", lineno: 1 }],
          },
        },
      ],
    });
    expect(JSON.stringify(scrubbed)).not.toContain("ada@acme.example");
    expect(JSON.stringify(scrubbed)).toContain("index.bundle");
  });

  it("scrubs an exception's messages and paths but keeps what symbolicates it", () => {
    const scrubbed = scrubEventProperties("$exception", {
      $exception_level: "fatal",
      $exception_message: "Failed for ada@acme.example with token=abcdef123456",
      $exception_list: [
        {
          type: "TypeError",
          value: "Cannot read ada@acme.example from https://work.zeke.so/x?token=secret",
          mechanism: { type: "onuncaughtexception", handled: false },
          stacktrace: {
            type: "raw",
            frames: [
              {
                platform: "hermes",
                filename: "/Users/ada/Library/app/index.bundle?platform=ios&token=secret",
                function: "send",
                lineno: 1,
                colno: 2345,
                chunk_id: "abc",
                in_app: true,
                context_line: "const password = 'hunter2'",
              },
            ],
          },
        },
      ],
    });
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain("ada@acme.example");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("/Users/ada");
    expect(scrubbed?.["$exception_level"]).toBe("fatal");
    expect(scrubbed?.["$exception_list"]).toEqual([
      {
        type: "TypeError",
        value: "Cannot read [email] from https://work.zeke.so/x",
        mechanism: { type: "onuncaughtexception", handled: false },
        stacktrace: {
          type: "raw",
          frames: [
            {
              platform: "hermes",
              filename: "/Users/[user]/Library/app/index.bundle",
              function: "send",
              lineno: 1,
              colno: 2345,
              chunk_id: "abc",
              in_app: true,
            },
          ],
        },
      },
    ]);
  });

  it("copies a thrown error without its secrets", () => {
    const error = new TypeError("No access for ada@acme.example (Bearer abcdefghijklmnop)");
    error.stack = [
      "TypeError: No access for ada@acme.example",
      "    at send (/Users/ada/zeke/index.bundle:1:20)",
    ].join("\n");
    const copy = sanitizedErrorOf(error);
    expect(copy.name).toBe("TypeError");
    expect(copy.message).toBe("No access for [email] (Bearer [redacted])");
    expect(copy.stack).toBe(
      [
        "TypeError: No access for [email]",
        "    at send (/Users/[user]/zeke/index.bundle:1:20)",
      ].join("\n"),
    );
    expect(sanitizedErrorOf("token=abc123secret").message).toBe("token=[redacted]");
    expect(sanitizedErrorOf(42).message).toBe("Non-error value thrown (number)");
  });
});

describe("mobile analytics", () => {
  it("does nothing at all in a build without a token", () => {
    const { analytics, calls, made } = makeAnalytics(undefined);
    expect(analytics.available).toBe(false);
    analytics.choose(true);
    analytics.track("app_opened", { cold_start: true });
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    analytics.choose(true);
    analytics.captureException(new Error("boom"));
    expect(made()).toBe(0);
    expect(calls).toEqual([]);
  });

  it("holds events until the choice is read, then sends them with who is signed in", () => {
    const { analytics, calls, captured } = makeAnalytics();
    analytics.track("app_opened", { cold_start: true });
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    expect(calls).toEqual([]);

    analytics.choose(true);
    expect(calls.slice(0, 5)).toEqual([
      ["register", { platform: "mobile-ios", environment: "production", app_version: "0.1.0" }],
      ["optIn"],
      ["identify", adaId],
      ["group", "workspace", acmeId],
      ["capture", "app_opened", { cold_start: true }],
    ]);
    // A launch with an account already signed in is not a new sign-in.
    expect(captured()).toEqual([["app_opened", { cold_start: true }]]);
  });

  it("never makes a client while the person has diagnostics off, and drops what waited", () => {
    const { analytics, calls, made } = makeAnalytics();
    analytics.track("app_opened", { cold_start: true });
    analytics.choose(false);
    analytics.track("screen_viewed", { screen: "/home" });
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    analytics.captureException(new Error("boom"));
    expect(made()).toBe(0);
    expect(calls).toEqual([]);
  });

  it("stops at once when turned off, sending nothing more, and resumes when turned back on", () => {
    const { analytics, calls, mayCapture } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    expect(mayCapture()).toBe(true);
    calls.length = 0;

    analytics.choose(false);
    expect(calls).toEqual([["optOut"]]);
    analytics.track("screen_viewed", { screen: "/home" });
    analytics.captureException(new Error("boom"));
    expect(calls).toEqual([["optOut"]]);
    expect(mayCapture()).toBe(false);

    analytics.choose(true);
    analytics.track("telemetry_preference_changed", { enabled: true });
    expect(calls.slice(1)).toEqual([
      ["optIn"],
      ["capture", "telemetry_preference_changed", { enabled: true }],
    ]);
  });

  it("records no replay until it is asked for, and only while diagnostics are on", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    expect(calls.map(([kind]) => kind)).not.toContain("startReplay");
    calls.length = 0;

    analytics.choose(true, true);
    analytics.choose(true, true);
    expect(calls).toEqual([["startReplay"]]);
    analytics.choose(true, false);
    expect(calls.slice(1)).toEqual([["stopReplay"]]);

    // Diagnostics off stop it before the client opts out, which would otherwise start it again.
    analytics.choose(true, true);
    calls.length = 0;
    analytics.choose(false, false);
    expect(calls).toEqual([["stopReplay"], ["optOut"]]);
    analytics.choose(true, false);
    expect(calls.slice(2)).toEqual([["optIn"]]);
  });

  it("sends and records nothing for an account whose choice is not known yet", () => {
    const { analytics, calls, mayCapture } = makeAnalytics();
    analytics.choose(true, true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    calls.length = 0;

    // Bram is on screen; what is known is still Ada's choice.
    const bram = session({ accountId: bramId, workspaceId: designId, accountCount: 2 });
    analytics.sessionChanged(bram, { accountId: adaId });
    analytics.track("screen_viewed", { screen: "/home" });
    analytics.captureException(new Error("boom"));
    expect(calls).toEqual([["stopReplay"]]);
    expect(mayCapture()).toBe(false);

    // The server says yes: what waited goes out as Bram, and never as Ada.
    analytics.sessionChanged(bram);
    expect(calls.slice(1).map((call) => call.slice(0, 2).join(" "))).toEqual([
      "reset",
      "register [object Object]",
      `identify ${bramId}`,
      "group workspace",
      "startReplay",
      "capture account_switched",
      "capture screen_viewed",
    ]);
  });

  it("drops what waited when the account turns out to have opted out", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    calls.length = 0;
    const bram = session({ accountId: bramId, workspaceId: designId });
    analytics.sessionChanged(bram, { accountId: adaId });
    analytics.track("screen_viewed", { screen: "/home" });
    analytics.sessionChanged(bram, { enabled: false });
    expect(calls).toEqual([["optOut"]]);

    // Back to Ada, who allows it: nothing of Bram's was kept.
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    expect(calls.map(([kind]) => kind)).toEqual(["optOut", "optIn", "capture"]);
    expect(JSON.stringify(calls)).not.toContain(bramId);
  });

  it("turned on after launch, identifies whoever is signed in by then", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(false);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    analytics.choose(true);
    expect(calls.slice(1, 4)).toEqual([
      ["optIn"],
      ["identify", adaId],
      ["group", "workspace", acmeId],
    ]);
  });

  it("records sign-in, workspace and account switches, and sign-out, by id alone", () => {
    const { analytics, calls, captured } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({}));
    // Ada signs in with Google and enters Acme.
    analytics.sessionChanged(session({ signingIn: true }));
    analytics.sessionChanged(session({ accountId: adaId, accountCount: 1, workspaceCount: 2 }));
    analytics.sessionChanged(
      session({ accountId: adaId, workspaceId: acmeId, accountCount: 1, workspaceCount: 2 }),
    );
    // Through the picker into Design.
    analytics.sessionChanged(session({ accountId: adaId, accountCount: 1, workspaceCount: 2 }));
    analytics.sessionChanged(
      session({ accountId: adaId, workspaceId: designId, accountCount: 1, workspaceCount: 2 }),
    );
    // Bram signs in beside her, then she switches back.
    analytics.sessionChanged(
      session({ accountId: adaId, workspaceId: designId, signingIn: true, accountCount: 1 }),
    );
    analytics.sessionChanged(
      session({ accountId: bramId, workspaceId: designId, accountCount: 2, workspaceCount: 1 }),
    );
    analytics.sessionChanged(
      session({ accountId: adaId, workspaceId: designId, accountCount: 2, workspaceCount: 2 }),
    );
    // Ada signs out: Bram is next; then Bram signs out too.
    analytics.sessionChanged(
      session({ accountId: adaId, workspaceId: designId, signingOut: true, accountCount: 2 }),
    );
    analytics.sessionChanged(
      session({ accountId: bramId, workspaceId: designId, signingOut: true, accountCount: 1 }),
    );
    analytics.sessionChanged(session({}));

    expect(captured()).toEqual([
      ["user_signed_in", { method: "google" }],
      ["workspace_switched", { workspace_count: 2 }],
      ["user_signed_in", { method: "google" }],
      ["account_switched", { account_count: 2 }],
      ["user_signed_out", {}],
      ["user_signed_out", {}],
    ]);
    const identity = calls
      .filter(([kind]) => kind !== "capture" && kind !== "register" && kind !== "optIn")
      .map((call) => call.join(" "));
    expect(identity).toEqual([
      `identify ${adaId}`,
      `group workspace ${acmeId}`,
      "unregister $groups",
      `group workspace ${designId}`,
      "reset",
      `identify ${bramId}`,
      `group workspace ${designId}`,
      "reset",
      `identify ${adaId}`,
      `group workspace ${designId}`,
      "reset",
      `identify ${bramId}`,
      `group workspace ${designId}`,
      "reset",
    ]);
    // Each sign-out is recorded as the person who signed out, before the client forgets them.
    const order = calls.map((call) => call.join(" "));
    const firstSignOut = order.indexOf("capture user_signed_out [object Object]");
    expect(order[firstSignOut + 1]).toBe("reset");
    expect(JSON.stringify(calls)).not.toContain("@");
  });

  it("registers the super properties again after every reset", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    analytics.sessionChanged(session({ accountId: bramId, workspaceId: acmeId }));
    analytics.sessionChanged(session({}));
    const superProperties = {
      platform: "mobile-ios",
      environment: "production",
      app_version: "0.1.0",
    };
    const resets = calls.flatMap((call, index) => (call[0] === "reset" ? [index] : []));
    expect(resets).toHaveLength(2);
    for (const index of resets) {
      expect(calls[index + 1]).toEqual(["register", superProperties]);
    }
    expect(calls[0]).toEqual(["register", superProperties]);
  });

  it("leaves the workspace group when out of every workspace", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    calls.length = 0;
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: null }));
    expect(calls).toEqual([["unregister", "$groups"]]);
    // Once is enough; back in a workspace, it joins it again.
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: null, accountCount: 1 }));
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: designId }));
    expect(calls.slice(1).filter(([kind]) => kind !== "capture")).toEqual([
      ["group", "workspace", designId],
    ]);
  });

  it("resets a prior account before opting back in after an account switch while off", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    analytics.sessionChanged(session({ accountId: adaId, workspaceId: acmeId }));
    analytics.choose(false);
    analytics.sessionChanged(session({ accountId: bramId, workspaceId: designId }));
    calls.length = 0;

    analytics.choose(true);

    const actions = calls.map(([kind, first]) =>
      typeof first === "string" ? `${kind} ${first}` : kind,
    );
    expect(actions.indexOf("reset")).toBeGreaterThanOrEqual(0);
    expect(actions.indexOf("reset")).toBeLessThan(actions.indexOf("optIn"));
    expect(actions.indexOf("optIn")).toBeLessThan(actions.indexOf(`identify ${bramId}`));
    expect(actions).not.toContain(`identify ${adaId}`);
  });

  it("reports an exception scrubbed, with metadata only", () => {
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    const error = new Error(
      "Could not open https://work.zeke.so/invite/abc?code=secret for ada@acme.example",
    );
    analytics.captureException(error, { boundary: "app", message: "typed text" });
    const [, name, message, , properties] = calls.at(-1) ?? [];
    expect(name).toBe("Error");
    // The invite's code unlocks it on its own: it never leaves either.
    expect(message).toBe("Could not open https://work.zeke.so/invite/:code for [email]");
    expect(properties).toEqual({ boundary: "app" });
  });
});

describe("the app's error boundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports a render error and shows the fallback, which can try again", async () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    // React logs the caught error; the test only needs the report.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reported: Array<Error> = [];
    let broken = true;
    const Child = () => {
      if (broken) {
        throw new Error("render failed for ada@acme.example");
      }
      return createElement("p", null, "fine");
    };
    let retry: (() => void) | undefined;
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          ReportingErrorBoundary,
          {
            onError: (error) => {
              reported.push(error);
            },
            fallback: (error, again) => {
              retry = again;
              return createElement("p", null, `fallback: ${error.name}`);
            },
          },
          createElement(Child),
        ),
      );
      await Promise.resolve();
    });
    expect(container.textContent).toBe("fallback: Error");
    expect(reported.map(({ message }) => message)).toEqual(["render failed for ada@acme.example"]);

    // The boundary's own report goes through the analytics, which scrubs it.
    const { analytics, calls } = makeAnalytics();
    analytics.choose(true);
    for (const error of reported) {
      analytics.captureException(error, { boundary: "app" });
    }
    expect(calls.at(-1)?.[2]).toBe("render failed for [email]");

    broken = false;
    await act(async () => {
      retry?.();
      await Promise.resolve();
    });
    expect(container.textContent).toBe("fine");
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it("keeps showing the fallback when reporting itself throws", async () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          ReportingErrorBoundary,
          {
            onError: () => {
              throw new Error("analytics broke");
            },
            fallback: () => createElement("p", null, "fallback"),
          },
          createElement(Failing),
        ),
      );
      await Promise.resolve();
    });
    expect(container.textContent).toBe("fallback");
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});
