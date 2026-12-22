import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { isStudioByokProvider, studioProviders } from "@zeke/shared/studioState";
import { useEffect, useRef } from "react";
import type { StudioStoreState } from "./studioStoreTypes.ts";

/**
 * First-run setup rules for Studio, kept pure so the page, Settings › Studio,
 * and tests read them the same way.
 */

/**
 * Setup shows only for a scope with nothing in it yet that never finished
 * setup by an explicit choice. Any chat, settled chat, or project means the
 * person already uses Studio, so they are never stopped by it.
 */
export const isStudioOnboardingActive = (state: StudioStoreState): boolean =>
  state.scope !== null &&
  state.enabled &&
  state.snapshotLoaded &&
  !state.onboardingCompleted &&
  state.selectedChatId === null &&
  state.chats.length === 0 &&
  state.archivedChatCount === 0 &&
  state.projects.length === 0;

export const readyStudioProviders = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): ReadonlyArray<StudioProvider> =>
  studioProviders.filter(
    (provider) => capabilities.find((cap) => cap.provider === provider)?.status === "ready",
  );

/** Plain status words for AI Accounts; `undefined` means the check has not answered yet. */
export const studioProviderStatusText = (
  capability: RunnerProviderCapability | undefined,
): string => {
  switch (capability?.status) {
    case "ready":
      return "Connected";
    case "signed_out":
      return isStudioByokProvider(capability.provider) ? "Not configured" : "Signed out";
    case "not_installed":
      return "Not installed";
    case "disconnected":
      return "Disconnected";
    case "unsupported_version":
      return "Update required";
    default:
      return "Checking…";
  }
};

export const studioFocusRecheckCooldownMillis = 4_000;

/**
 * While `active`, re-reads capabilities when the window regains focus (the
 * person may have just installed or signed in to a tool in a browser or
 * Terminal), at most once per cooldown.
 *
 * Calls `refresh(true)` — a plain capability probe — never the per-provider
 * `recheck` action, which retires every saved provider session in Main.
 */
export const useStudioFocusRecheck = (
  active: boolean,
  refresh: (force?: boolean) => Promise<void>,
  cooldownMillis: number = studioFocusRecheckCooldownMillis,
): void => {
  const lastRunRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!active) {
      return undefined;
    }
    const onFocus = () => {
      if (inFlightRef.current) {
        return;
      }
      const now = Date.now();
      if (lastRunRef.current !== null && now - lastRunRef.current < cooldownMillis) {
        return;
      }
      lastRunRef.current = now;
      inFlightRef.current = true;
      void refresh(true)
        .catch(() => undefined)
        .finally(() => {
          inFlightRef.current = false;
          lastRunRef.current = Date.now();
        });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [active, refresh, cooldownMillis]);
};
