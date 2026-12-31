import type { StudioProvider } from "@zeke/shared/studioState";

/**
 * Whether Pi is given the tools of connected apps. The rest is built and tested, but no real
 * model has yet found and called one through Pi's `tool_search`. Turn it on once one has.
 */
export const canPiUseConnectedApps: boolean = false;

/** For the window, which says so in a thread whose agent can't use them. */
export const canAgentUseConnectedApps = (provider: StudioProvider): boolean =>
  provider !== "pi" || canPiUseConnectedApps;
