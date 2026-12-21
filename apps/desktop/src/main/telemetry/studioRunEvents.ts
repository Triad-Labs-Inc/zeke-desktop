import type { AnalyticsEventMap } from "@zeke/shared/analyticsEvents";
import type { SupervisedStudioEvent } from "../studio/runnerSupervisorTypes.ts";

/**
 * Studio's run lifecycle as product analytics: which harness ran, how
 * long, and how it ended. Only that: never the prompt, the model's answer,
 * a path, a diff or a raw error message.
 */

type StudioRunEventName = "studio_run_started" | "studio_run_completed" | "studio_run_failed";

export type StudioRunAnalytics = {
  readonly [Name in StudioRunEventName]: {
    readonly event: Name;
    readonly properties: AnalyticsEventMap[Name];
  };
}[StudioRunEventName];

/** A run's error code is kept only when it is a short fixed code, never free text. */
const fixedCode = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** At most this many started runs are remembered, to say each start once. */
const maxRememberedStarts = 500;

const durationOf = (from: string | null, to: string | null): number | undefined => {
  if (from === null || to === null) {
    return undefined;
  }
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
};

/**
 * Follows the supervisor's events (`RunnerSupervisor.subscribe`) and
 * answers the analytics event each one means, or `null`. A run is said to
 * start once, the first time it is seen running; a cancelled run, which
 * the person stopped, is neither completed nor failed.
 */
export const makeStudioRunAnalytics = () => {
  const started = new Set<string>();
  return (event: SupervisedStudioEvent): StudioRunAnalytics | null => {
    if (event.kind !== "committed" || event.detail === undefined) {
      return null;
    }
    const detail = event.detail;
    if (detail.kind === "run_updated" && detail.run.status === "running") {
      if (started.has(detail.run.runId)) {
        return null;
      }
      if (started.size >= maxRememberedStarts) {
        started.clear();
      }
      started.add(detail.run.runId);
      return { event: "studio_run_started", properties: { harness: detail.run.target.provider } };
    }
    if (detail.kind !== "run_finished") {
      return null;
    }
    const run = detail.run;
    started.delete(run.runId);
    const harness = run.target.provider;
    const duration = durationOf(run.startedAt ?? run.createdAt, run.finishedAt);
    if (run.status === "completed") {
      return {
        event: "studio_run_completed",
        properties: { harness, duration_ms: duration ?? 0 },
      };
    }
    if (run.status === "failed" || run.status === "interrupted") {
      const code = run.errorCode;
      return {
        event: "studio_run_failed",
        properties: {
          harness,
          ...(duration === undefined ? {} : { duration_ms: duration }),
          failure_kind:
            run.status === "interrupted"
              ? "interrupted"
              : code !== null && fixedCode.test(code)
                ? code
                : "failed",
        },
      };
    }
    return null;
  };
};
