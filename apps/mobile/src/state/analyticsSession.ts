import type { AnalyticsSession, MobileAnalytics } from "../lib/analytics.ts";
import { currentWorkspaceId } from "./j1Router.ts";
import { j1StateOf, type SessionSnapshot } from "./sessionController.ts";

/** What analytics may know of the session: ids and counts, never a name or an email. */
export const analyticsSessionOf = (snapshot: SessionSnapshot): AnalyticsSession => ({
  accountId: snapshot.account?.id ?? null,
  workspaceId: snapshot.phase === "signed-in" ? currentWorkspaceId(j1StateOf(snapshot)) : null,
  accountCount: snapshot.accounts.filter(({ signedIn }) => signedIn).length,
  workspaceCount:
    snapshot.workspaces.status === "loaded" ? snapshot.workspaces.workspaces.length : 0,
  signingIn: snapshot.signIn.status === "exchanging",
  signingOut: snapshot.signingOut,
});

/**
 * Keeps analytics in step with the session: the person's choice once the
 * phone has read it (the session leaves `checking` only after), then every
 * change of it, and who is signed in. Returns the unsubscribe.
 */
export const followSessionForAnalytics = (
  session: {
    readonly getSnapshot: () => SessionSnapshot;
    readonly subscribe: (listener: () => void) => () => void;
  },
  analytics: Pick<MobileAnalytics, "start" | "setEnabled" | "sessionChanged">,
): (() => void) => {
  let enabled: boolean | undefined;
  const changed = () => {
    const snapshot = session.getSnapshot();
    if (snapshot.phase === "checking") {
      return;
    }
    if (enabled === undefined) {
      enabled = snapshot.telemetryEnabled;
      analytics.start(enabled);
    } else if (snapshot.telemetryEnabled !== enabled) {
      enabled = snapshot.telemetryEnabled;
      analytics.setEnabled(enabled);
    }
    analytics.sessionChanged(analyticsSessionOf(snapshot));
  };
  changed();
  return session.subscribe(changed);
};
