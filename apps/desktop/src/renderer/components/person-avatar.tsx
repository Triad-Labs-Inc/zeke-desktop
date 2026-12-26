import { avatarTint } from "../lib/avatarTint.ts";
import { initialOf } from "../lib/initials.ts";
import type { Presence } from "../lib/useLive.ts";
import { cn } from "../lib/utils.ts";
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarImage,
  type AvatarShape,
  type AvatarSize,
} from "./ui/avatar.tsx";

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
 * A person's initial on their tint (`avatarTint.ts`), the one avatar every
 * screen draws for a person. `userId` and `name` are `null` for an author
 * whose account was deleted: a neutral circle with "?". `userId` alone is
 * `null` for an app: its initial on the neutral colour. With a `picture`
 * (an address the window may load, such as a Slack picture through the
 * app's scheme), the picture shows over the initial once it loads. It is
 * decoration: the person's name is always written beside it.
 */
export function InitialAvatar({
  userId,
  name,
  size,
  shape,
  picture,
  lazy,
}: {
  userId: string | null;
  name: string | null;
  size?: AvatarSize;
  /** `square` for an app, such as a Slack app in Settings › Slack › Apps. */
  shape?: AvatarShape;
  picture?: string | null;
  /** Defer fetching offscreen pictures (e.g. long mention picker lists). */
  lazy?: boolean;
}) {
  return (
    <Avatar aria-hidden="true" size={size} shape={shape}>
      {picture === undefined || picture === null ? null : (
        <AvatarImage src={picture} alt="" loading={lazy === true ? "lazy" : undefined} />
      )}
      <AvatarFallback className={avatarTint(userId)}>
        {name === null ? "?" : initialOf(name)}
      </AvatarFallback>
    </Avatar>
  );
}

/**
 * A person's avatar as the Members page and a channel's people show them,
 * with their presence as a small dot on its corner. `presence` is
 * `undefined` when the app does not know it (the connection is down, or
 * the room tells this person nothing about them): no dot then, never a
 * stale one.
 */
export function PersonAvatar({
  userId,
  name,
  presence,
}: {
  userId: string;
  name: string;
  presence: Presence | undefined;
}) {
  return (
    <Avatar>
      <AvatarFallback aria-hidden="true" className={avatarTint(userId)}>
        {initialOf(name)}
      </AvatarFallback>
      {presence === undefined ? null : (
        <AvatarBadge
          role="img"
          aria-label={presenceLabel[presence]}
          title={presenceLabel[presence]}
          className={dotClass[presence]}
        />
      )}
    </Avatar>
  );
}

/** {@link dotClass} for the small dot, with thinner rings. */
const smallDotClass: Record<Presence, string> = {
  online: "bg-online",
  away: "border border-away bg-background",
  offline: "border border-muted-foreground/50 bg-background",
};

/**
 * A person's presence as a small dot beside their name, as a one-to-one's
 * header shows it. The dot itself is
 * decoration; the words go to screen readers after the name (", online"),
 * so the button or heading it sits in is named "Grace Hopper, online".
 * Nothing when the presence is not known, as for {@link PersonAvatar}.
 */
export function PresenceDot({ presence }: { presence: Presence | undefined }) {
  if (presence === undefined) {
    return null;
  }
  return (
    <>
      <span
        aria-hidden="true"
        title={presenceLabel[presence]}
        className={cn("size-2 shrink-0 rounded-full", smallDotClass[presence])}
      />
      <PresenceWords presence={presence} />
    </>
  );
}

/** A person's presence for screen readers, after their name: ", online". */
export function PresenceWords({ presence }: { presence: Presence | undefined }) {
  return presence === undefined ? null : (
    <span className="sr-only">, {presenceLabel[presence].toLowerCase()}</span>
  );
}

/**
 * The dot on a face in Home's sidebar, only while the person is online,
 * ringed in its row's colour (`--row-bg`). Decoration: `PresenceWords`
 * says every presence.
 */
export function OnlineDot({ presence }: { presence: Presence | undefined }) {
  return presence === "online" ? (
    <span
      aria-hidden="true"
      data-presence={presence}
      title={presenceLabel[presence]}
      className="absolute -right-[3px] -bottom-[3px] size-[9px] rounded-full border-[1.5px] border-(--row-bg) bg-online"
    />
  ) : null;
}

/**
 * A person's presence as a dot on the lower right of a larger avatar, as
 * the DMs list shows it, ringed in the list's colour. Decoration only:
 * the row says the presence to screen readers after the name.
 */
export function AvatarPresenceDot({ presence }: { presence: Presence | undefined }) {
  if (presence === undefined) {
    return null;
  }
  return (
    <span
      aria-hidden="true"
      data-presence={presence}
      title={presenceLabel[presence]}
      className={cn(
        "absolute -right-px -bottom-px size-2.5 rounded-full ring-2 ring-sidebar",
        dotClass[presence],
      )}
    />
  );
}
