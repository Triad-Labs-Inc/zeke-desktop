import type { StudioProvider, StudioProviderHealthStatus } from "@zeke/shared";
import { cn } from "../../lib/utils.ts";

/**
 * Subtle monochrome vector glyphs and calm semantic status indicators for
 * Studio's three local CLI harnesses (Claude Code, Codex, Antigravity).
 */
export function StudioProviderIcon({
  provider,
  className,
}: {
  readonly provider: StudioProvider;
  readonly className?: string;
}) {
  if (provider === "claude-code") {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-provider-icon="claude-code"
        className={cn("size-3.5 shrink-0", className)}
      >
        <path
          d="M8 1.75v12.5M2.6 4.9l10.8 6.2M13.4 4.9L2.6 11.1"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (provider === "codex") {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        data-provider-icon="codex"
        className={cn("size-3.5 shrink-0", className)}
      >
        <path
          d="M8 2L13 4.9v6.2L8 14L3 11.1V4.9L8 2Z"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <circle cx="8" cy="8" r="1.7" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-provider-icon="antigravity"
      className={cn("size-3.5 shrink-0", className)}
    >
      <path
        d="M8 2.2L13.2 12.8H2.8L8 2.2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="9.4" r="1.2" fill="currentColor" />
    </svg>
  );
}

const statusScreenReaderLabel: Readonly<Record<StudioProviderHealthStatus, string>> = {
  ready: " (ready)",
  disconnected: " (disconnected)",
  signed_out: " (sign in required)",
  not_installed: " (not installed)",
  unsupported_version: " (update required)",
};

export function StudioProviderStatusDot({
  status,
}: {
  readonly status: StudioProviderHealthStatus | undefined;
}) {
  if (status === undefined) {
    return null;
  }
  return (
    <>
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          status === "ready" ? "bg-online" : "bg-muted-foreground/50",
        )}
      />
      <span className="sr-only">{statusScreenReaderLabel[status]}</span>
    </>
  );
}
