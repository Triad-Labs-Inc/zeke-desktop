import type { AnalyticsChoices, AnalyticsSession, MobileAnalytics } from "../lib/analytics.ts";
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

const analyticsChoicesOf = (snapshot: SessionSnapshot): AnalyticsChoices => ({
  accountId: snapshot.telemetryAccountId,
  enabled: snapshot.telemetryEnabled,
  sessionReplay: snapshot.sessionReplayEnabled,
});

/**
 * Keeps analytics in step with the session: who is signed in and what they
 * allow, from when the phone has read it (the session leaves `checking`
 * only after). Returns the unsubscribe.
 */
export const followSessionForAnalytics = (
  session: {
    readonly getSnapshot: () => SessionSnapshot;
    readonly subscribe: (listener: () => void) => () => void;
  },
  analytics: Pick<MobileAnalytics, "sessionChanged">,
): (() => void) => {
  const changed = () => {
    const snapshot = session.getSnapshot();
    if (snapshot.phase === "checking") {
      return;
    }
    analytics.sessionChanged(analyticsSessionOf(snapshot), analyticsChoicesOf(snapshot));
  };
  changed();
  return session.subscribe(changed);
};
