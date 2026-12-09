import type { LiveStatus } from "../lib/liveRoom.ts";
import { Banner } from "./Banner.tsx";

/**
 * The calm line at the top of Home while the live connection is down or
 * the lists could not be loaded. Nothing shows while connecting or
 * connected with the lists up to date.
 */
export function LiveBanner({
  status,
  problem,
  onRetry,
}: {
  readonly status: LiveStatus;
  readonly problem: string | null;
  readonly onRetry: () => void;
}) {
  if (problem !== null) {
    return <Banner tone="offline" message={problem} actionLabel="Try again" onAction={onRetry} />;
  }
  if (status === "reconnecting") {
    return <Banner tone="offline" message="Reconnecting…" />;
  }
  if (status === "offline") {
    return (
      <Banner
        tone="offline"
        message="You're offline. Showing what's on this phone."
        actionLabel="Try again"
        onAction={onRetry}
      />
    );
  }
  return null;
}
