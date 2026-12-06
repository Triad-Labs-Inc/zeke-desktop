import type { AccountsViewEncoded } from "@zeke/shared";
import { workspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { useState } from "react";
import { initialOf } from "../lib/initials.ts";
import { cn } from "../lib/utils.ts";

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
  // Kept by address, so a new picture is tried again without an effect.
  const [failedSrc, setFailedSrc] = useState<string | undefined>(undefined);
  // A picture withheld (`workspaceIconSrc`: its account not signed in) is
  // tried again when it comes back: a failure while offline never sticks.
  if (src === undefined && failedSrc !== undefined) {
    setFailedSrc(undefined);
  }
  const showsPicture = src !== undefined && src !== failedSrc;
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
            onError={() => setFailedSrc(src)}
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
