import type { TelemetryViewEncoded } from "@zeke/shared";

/**
 * Calls `load` once, the first time the main process says diagnostics are
 * on (`available && enabled`), and never before: a person who turned them
 * off never even loads PostHog's bundle. `startAnalytics.ts`, once loaded,
 * follows the switch from there.
 */
export const loadAnalyticsWhenEnabled = (
  telemetry: {
    readonly getTelemetry: () => Promise<TelemetryViewEncoded>;
    readonly onTelemetryChanged: (listener: (view: TelemetryViewEncoded) => void) => () => void;
  },
  load: () => void,
): void => {
  let loaded = false;
  const check = (view: TelemetryViewEncoded) => {
    if (loaded || !view.available || !view.enabled) {
      return;
    }
    loaded = true;
    stop();
    load();
  };
  const stop = telemetry.onTelemetryChanged(check);
  telemetry.getTelemetry().then(check, (error: unknown) => {
    console.error("Could not get the diagnostics setting", error);
  });
};
