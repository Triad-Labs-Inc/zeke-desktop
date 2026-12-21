import type { TelemetryViewEncoded } from "@zeke/shared";
import { posthog } from "posthog-js/dist/module.no-external";
// Compiled in, so PostHog never loads a script for replay or for
// exceptions (`disable_external_dependency_loading`, and the window's
// `script-src 'self'`).
import "posthog-js/dist/posthog-recorder";
import "posthog-js/dist/exception-autocapture";
import { createPostHogAnalytics } from "./analytics.ts";
import { analyticsWhereabouts, setAnalyticsClient } from "./analyticsClient.ts";

/**
 * Plugs PostHog into the window's analytics (`analyticsClient.ts`) and
 * follows Settings › General's switch from the main process. `main.tsx`
 * imports this only in a build with a PostHog token, so any other build
 * never even loads PostHog.
 */
export const startAnalytics = (token: string) => {
  const analytics = createPostHogAnalytics(posthog, { token });
  const follow = (view: TelemetryViewEncoded) => {
    setAnalyticsClient(analytics.follow(view, analyticsWhereabouts()) ? analytics.client : null);
  };
  // A pushed view is always the newest: the first answer counts only if none came before it.
  let pushed = false;
  window.zeke.onTelemetryChanged((view) => {
    pushed = true;
    follow(view);
  });
  window.zeke.getTelemetry().then(
    (view) => {
      if (!pushed) {
        follow(view);
      }
    },
    (error: unknown) => {
      console.error("Could not get the diagnostics setting", error);
    },
  );
};
