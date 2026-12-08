import type { AccountsViewEncoded } from "@zeke/shared";
import { workspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { useEffect, useState } from "react";
import { initialOf } from "../lib/initials.ts";
import { cn } from "../lib/utils.ts";

/** Bounded backoff delays before retrying a picture that failed while signed in. */
const retryDelaysMs = [2_000, 8_000, 30_000] as const;

interface FailureState {
  readonly src: string;
  /** True while showing the initial fallback; cleared by a retry timer or `online`. */
  readonly hidden: boolean;
  /** How many load errors have occurred for `src` without a successful load. */
  readonly attempts: number;
}

/**
 * The `<img>` address of a workspace's picture, reached through
 * `accountId`, or `undefined` while it has none or that account is not
 * `signed-in`. The main process serves a picture only with a confirmed
 * sign-in, so an address asked before (a cold start still `checking`, or
 * `unreachable`) would only fail; withheld, the initial shows until the
 * sign-in is confirmed, then the picture loads. The address names the
 * picture's version, so a new picture is a new address and the old one is
 * never shown again.
 */
export function workspaceIconSrc(
  accounts: AccountsViewEncoded | undefined,
  accountId: string,
  workspace: { readonly id: string; readonly iconVersion?: number },
): string | undefined {
  const signedIn = accounts?.accounts.some(
    (account) => account.id === accountId && account.status === "signed-in",
  );
  return workspace.iconVersion === undefined || signedIn !== true
    ? undefined
    : workspaceIconPictureUrl({
        accountId,
        workspaceId: workspace.id,
        version: workspace.iconVersion,
      });
}

/**
 * A workspace's picture on a rounded square, or its initial when it has
 * none or the picture does not load. Decorative: the workspace's name is
 * always written next to it or on the control around it.
 */
export function WorkspaceAvatar({
  name,
  src,
  className,
}: {
  name: string;
  src?: string | undefined;
  className?: string;
}) {
  // Kept by address, so a new picture or a withheld-then-restored address
  // starts fresh without an effect.
  const [failure, setFailure] = useState<FailureState | null>(null);
  if (failure !== null && failure.src !== src) {
    setFailure(null);
  }
  const activeFailure = failure !== null && failure.src === src ? failure : null;
  const hidden = activeFailure?.hidden === true;
  const attempts = activeFailure?.attempts ?? 0;

  // Retry a failed load with bounded backoff (for transient server outages
  // that keep the account `signed-in`), and immediately when back online.
  useEffect(() => {
    if (!hidden || src === undefined) {
      return undefined;
    }
    const retryOnOnline = () => setFailure(null);
    window.addEventListener("online", retryOnOnline);
    const delay = retryDelaysMs[attempts - 1];
    const timer =
      delay === undefined
        ? undefined
        : window.setTimeout(() => {
            setFailure((prev) =>
              prev?.src === src && prev.hidden ? { ...prev, hidden: false } : prev,
            );
          }, delay);
    return () => {
      window.removeEventListener("online", retryOnOnline);
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, [hidden, attempts, src]);

  const showsPicture = src !== undefined && !hidden;
  return (
    <span
      aria-hidden="true"
      data-slot="workspace-avatar"
      className={cn(
        "relative flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-sidebar-accent font-display text-base/5 font-bold text-sidebar-accent-foreground",
        className,
      )}
    >
      {showsPicture ? (
        <>
          <img
            src={src}
            alt=""
            draggable={false}
            className="size-full object-cover"
            onLoad={() => setFailure(null)}
            onError={() =>
              setFailure((prev) => ({
                src,
                hidden: true,
                attempts: prev?.src === src ? prev.attempts + 1 : 1,
              }))
            }
          />
          {/* An image paints over an inset shadow of its own, so the ring sits above it. */}
          <span className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-black/6 ring-inset dark:ring-white/8" />
        </>
      ) : (
        initialOf(name)
      )}
    </span>
  );
}
