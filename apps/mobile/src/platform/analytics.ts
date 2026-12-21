import { getLocales } from "expo-localization";
import PostHog from "posthog-react-native";
import { Platform } from "react-native";
import {
  type AnalyticsClient,
  createMobileAnalytics,
  scrubEventProperties,
  type TelemetryConfig,
} from "../lib/analytics.ts";
import { appConfig } from "./appConfig.ts";

type EventProperties = NonNullable<Parameters<PostHog["capture"]>[1]>;
type JsonValue = EventProperties[string];

/** What PostHog's types take: `scrubEventProperties` already leaves only JSON values. */
const jsonOf = (value: unknown): JsonValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const items: ReadonlyArray<unknown> = value;
    return items.map(jsonOf);
  }
  if (typeof value === "object") {
    return propertiesOf(value);
  }
  return null;
};

const propertiesOf = (value: object): EventProperties => {
  const out: EventProperties = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = jsonOf(item);
  }
  return out;
};

/**
 * The one module that speaks to `posthog-react-native`. Session replay is
 * left off here and records only between `startReplay` and `stopReplay`,
 * always with the masking below: it masks every text input, every image and every sandboxed view (the doc
 * editor's WebView among them), and records neither logs nor network
 * calls. JavaScript crashes and unhandled promise rejections are caught by
 * the SDK's own handlers, which pass each error on to the handler before
 * them (React Native's red screen, or its crash), so nothing is swallowed.
 */
const createPostHogClient = (
  config: TelemetryConfig,
  mayCapture: () => boolean,
): AnalyticsClient => {
  const posthog = new PostHog(config.projectToken, {
    host: config.host,
    // Nothing kept on disk: the person's choice lives in the cache database
    // (`device_meta`), and a stored identity or workspace group would
    // outlive a sign-out or an account switch at the next cold launch.
    persistence: "memory",
    // The server's proxy forwards no address, so PostHog would only locate Cloudflare.
    disableGeoip: true,
    personProfiles: "identified_only",
    // `app_opened` and `screen_viewed` are ours; PostHog's lifecycle events would repeat them.
    captureAppLifecycleEvents: false,
    // A push's title and body, and this phone's push token, stay out of analytics.
    capturePushNotificationOpened: false,
    capturePushNotificationSubscriptions: false,
    rageClickConfig: { enabled: false },
    // Read once, at setup: on, it would record before anyone asked for it.
    enableSessionReplay: false,
    sessionReplayConfig: {
      maskAllTextInputs: true,
      maskAllImages: true,
      maskAllSandboxedViews: true,
      // Where a finger went says what was tapped; replay shows screens only.
      captureTouches: false,
      captureLog: false,
      captureNetworkTelemetry: false,
    },
    errorTracking: {
      autocapture: {
        uncaughtExceptions: true,
        unhandledRejections: true,
        console: false,
        // Native crash reports skip `before_send`, so they stay off until their scrubbing is ours.
        nativeCrashes: false,
      },
      exceptionSteps: { enabled: false },
    },
    before_send: (event) => {
      if (!mayCapture()) {
        return null;
      }
      const properties = scrubEventProperties(event.event, event.properties ?? {});
      if (properties === null) {
        return null;
      }
      const { $set, $set_once, ...rest } = event;
      return {
        ...rest,
        properties: propertiesOf(properties),
        ...($set === undefined
          ? {}
          : { $set: propertiesOf(scrubEventProperties("$set", $set) ?? {}) }),
        ...($set_once === undefined
          ? {}
          : { $set_once: propertiesOf(scrubEventProperties("$set_once", $set_once) ?? {}) }),
      };
    },
  });
  return {
    register: (properties) => {
      void posthog.register(propertiesOf(properties)).catch(() => undefined);
    },
    capture: (event, properties) => posthog.capture(event, propertiesOf(properties)),
    identify: (distinctId) => posthog.identify(distinctId),
    group: (groupType, groupKey) => posthog.group(groupType, groupKey),
    unregister: (property) => {
      void posthog.unregister(property).catch(() => undefined);
    },
    reset: () => posthog.reset(),
    optIn: () => {
      void posthog.optIn().catch(() => undefined);
    },
    optOut: () => {
      void posthog.optOut().catch(() => undefined);
    },
    startReplay: () => {
      void posthog.startSessionRecording().catch(() => undefined);
    },
    stopReplay: () => {
      void posthog.stopSessionRecording().catch(() => undefined);
    },
    captureException: (error, properties) =>
      posthog.captureException(error, propertiesOf(properties)),
  };
};

const locale = (() => {
  try {
    return getLocales()[0]?.languageTag;
  } catch {
    return undefined;
  }
})();

/** The phone's analytics: does nothing unless this build has a project token and the person agrees. */
export const mobileAnalytics = createMobileAnalytics({
  config: appConfig.telemetry,
  createClient: createPostHogClient,
  superProperties: {
    platform: Platform.OS === "ios" ? "mobile-ios" : "mobile-android",
    environment: appConfig.build === "development" ? "development" : "production",
    os_version: String(Platform.Version),
    ...(appConfig.version === undefined ? {} : { app_version: appConfig.version }),
    ...(locale === undefined ? {} : { locale }),
  },
});
