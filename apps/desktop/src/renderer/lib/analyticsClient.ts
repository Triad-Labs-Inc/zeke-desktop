import type { AnalyticsEventMap, AnalyticsEventName } from "@zeke/shared/analyticsEvents";

/**
 * What the window tells product analytics: who is signed in (opaque ids
 * only), which screen is on show, a few typed events and errors. The
 * calls are no-ops until `lib/analytics.ts` plugs PostHog in, which
 * happens only in a build with telemetry and while the person allows it
 * (Settings › General), so the rest of the window never imports PostHog.
 */

/** The signed-in person and the workspace on screen, as opaque ids. */
export interface AnalyticsIdentity {
  readonly userId: string;
  readonly workspaceId: string | null;
  readonly workspaceRole?: string;
}

export interface AnalyticsClient {
  identify(identity: AnalyticsIdentity | null): void;
  screen(path: string): void;
  capture<Name extends AnalyticsEventName>(event: Name, properties: AnalyticsEventMap[Name]): void;
  captureException(error: unknown): void;
}

let client: AnalyticsClient | null = null;
// Kept, so a client plugged in later starts from where the window is.
let lastIdentity: AnalyticsIdentity | null = null;
let lastScreen: string | null = null;

/** Who is signed in and which screen is on show, as last told; for a client being turned on. */
export const analyticsWhereabouts = (): {
  readonly identity: AnalyticsIdentity | null;
  readonly screen: string | null;
} => ({ identity: lastIdentity, screen: lastScreen });

/**
 * Plugs the PostHog client in, or takes it out; a client newly plugged in
 * hears the current identity and screen at once. Plugging the same client
 * in again changes nothing.
 */
export const setAnalyticsClient = (next: AnalyticsClient | null) => {
  if (next === client) {
    return;
  }
  client = next;
  if (next !== null) {
    next.identify(lastIdentity);
    if (lastScreen !== null) {
      next.screen(lastScreen);
    }
  }
};

const sameIdentity = (a: AnalyticsIdentity | null, b: AnalyticsIdentity | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.userId === b.userId &&
    a.workspaceId === b.workspaceId &&
    a.workspaceRole === b.workspaceRole);

export const analyticsIdentify = (identity: AnalyticsIdentity | null) => {
  if (sameIdentity(identity, lastIdentity)) {
    return;
  }
  lastIdentity = identity;
  client?.identify(identity);
};

/** `path` is a route template such as `/channel` or `/settings/general`, never a real address. */
export const analyticsScreen = (path: string) => {
  if (path === lastScreen) {
    return;
  }
  lastScreen = path;
  client?.screen(path);
};

export const analyticsCapture = <Name extends AnalyticsEventName>(
  event: Name,
  properties: AnalyticsEventMap[Name],
) => {
  client?.capture(event, properties);
};

export const analyticsException = (error: unknown) => {
  client?.captureException(error);
};
