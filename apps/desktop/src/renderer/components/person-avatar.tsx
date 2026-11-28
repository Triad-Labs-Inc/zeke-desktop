import { initialOf } from "../lib/initials.ts";
import type { Presence } from "../lib/useLive.ts";
import { cn } from "../lib/utils.ts";

/** What each dot says to a screen reader. */
const presenceLabel: Record<Presence, string> = {
  online: "Online",
  away: "Away",
  offline: "Offline",
};

/** The dot's look: filled when online, a ring when away, a faint ring when offline. */
const dotClass: Record<Presence, string> = {
  online: "bg-online",
  away: "border-2 border-away bg-background",
  offline: "border-2 border-muted-foreground/50 bg-background",
};

/**
 * A person's initial in a circle, as the Members page and a channel's
 * people show them, with their presence as a small dot on its corner.
 * `presence` is `undefined` when the app does not know it (the connection
 * is down, or the room tells this person nothing about them): no dot then,
 * never a stale one.
 */
export function PersonAvatar({ name, presence }: { name: string; presence: Presence | undefined }) {
  return (
    <span className="relative flex size-8 shrink-0">
      <span
        aria-hidden="true"
        className="flex size-8 items-center justify-center rounded-full bg-muted font-medium text-muted-foreground"
      >
        {initialOf(name)}
      </span>
      {presence === undefined ? null : (
        <span
          role="img"
          aria-label={presenceLabel[presence]}
          title={presenceLabel[presence]}
          className={cn(
            "absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-background",
            dotClass[presence],
          )}
        />
      )}
    </span>
  );
}
