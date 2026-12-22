import type { WorkspaceMember } from "@zeke/db";
import type { AnalyticsEventMap, AnalyticsEventName } from "@zeke/shared/analyticsEvents";
import { Cause, Context, Effect } from "effect";

/**
 * Product analytics and error tracking. Every server feature that records an
 * event asks this service and names no vendor; `Server.ts` chooses the
 * PostHog implementation (`postHogAnalytics.ts`) when `POSTHOG_PROJECT_TOKEN`
 * is set (`analyticsSetUp.ts`), or {@link Analytics.disabled} when not.
 *
 * Identity is pseudonymous: `distinctId` is the user's opaque id and
 * `workspaceId` joins the `workspace` group. Pass only ids that a route has
 * already verified (`WorkspaceMember`, the signed-in user), never ids from a
 * payload. Properties are metadata (`analyticsEvents.ts`), never content.
 *
 * An event about a person (`distinctId`) is sent only while they allow it:
 * the implementation asks their account's choice (`AnalyticsPreferences`)
 * for every one, so a caller never has to.
 *
 * Neither method ever fails or waits on PostHog: sends run in the request's
 * background and a failure is only logged.
 */
export interface AnalyticsService {
  /** Whether events go anywhere. */
  readonly enabled: boolean;
  readonly capture: <E extends AnalyticsEventName>(input: {
    readonly distinctId: string;
    readonly event: E;
    readonly properties?: AnalyticsEventMap[E];
    readonly workspaceId?: string;
  }) => Effect.Effect<void>;
  readonly captureException: (input: {
    /** An `Error`, an Effect `Cause`, a tagged error or anything thrown. */
    readonly error: unknown;
    readonly distinctId?: string;
    readonly workspaceId?: string;
    readonly properties?: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
}

const disabled: AnalyticsService = {
  enabled: false,
  capture: () => Effect.void,
  captureException: () => Effect.void,
};

/**
 * A `Context.Reference` whose default is {@link Analytics.disabled}: a
 * handler that is not given analytics (a test, a stage without a database)
 * records nothing, with no provide needed. `Server.ts` provides the real one.
 */
export const Analytics = Object.assign(
  Context.Reference<AnalyticsService>("@zeke/server/Analytics", {
    defaultValue: () => disabled,
  }),
  {
    /** Used when `POSTHOG_PROJECT_TOKEN` is unset, on stages without a database, and in tests. */
    disabled,
  },
);

/**
 * Tells error tracking of a defect in a background job (a queue's message,
 * a cron run) and lets it go on as before: retries and logs are unchanged.
 * Failures the job expects are not reported; nor is an interruption.
 */
export const reportDefects =
  (analytics: AnalyticsService, job: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.tapCause((cause) =>
        Cause.hasDies(cause)
          ? analytics.captureException({ error: cause, properties: { job } })
          : Effect.void,
      ),
    );

/**
 * Records `event` for a verified member: their user id as the person and
 * their workspace as the group. Never fails.
 */
export const captureMemberEvent = <E extends AnalyticsEventName>(
  member: WorkspaceMember,
  event: E,
  ...properties: [AnalyticsEventMap[E]] | []
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const analytics = yield* Analytics;
    const [props] = properties;
    yield* analytics.capture({
      distinctId: member.userId,
      workspaceId: member.workspaceId,
      event,
      ...(props === undefined ? {} : { properties: props }),
    });
  });
