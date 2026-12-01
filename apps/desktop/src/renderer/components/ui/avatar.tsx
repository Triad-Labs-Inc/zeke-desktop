import {
  Avatar as AvatarPrimitive,
  AvatarFallback as AvatarFallbackPrimitive,
  AvatarImage as AvatarImagePrimitive,
} from "@ui-sdk/react/avatar";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (avatar, avatar-image,
// avatar-fallback) and show the image's loading state as
// data-loading-status. The badge, the group and the group's count are
// plain elements, in shadcn as here, so they set their own.

const avatarVariants = cva(
  "relative flex shrink-0 rounded-full font-semibold leading-none text-foreground select-none",
  {
    variants: {
      size: {
        // The person's own row in Settings › Slack.
        lg: "size-9 text-sm",
        // A message's author, and a person on the Members page or in a
        // channel's people.
        default: "size-8 text-[13px]",
        // An account in the rail.
        sm: "size-7 text-xs",
        // A message's author, quoted in a dialog (the delete confirmation).
        quote: "size-6 text-[11px]",
        // The channel header's people.
        xs: "size-5 text-[10px]",
        // A direct message in the sidebar.
        "2xs": "size-[18px] text-[10px]",
      },
    },
    defaultVariants: {
      size: "default",
    },
  },
);

/** The sizes an avatar comes in. */
type AvatarSize = NonNullable<VariantProps<typeof avatarVariants>["size"]>;

type AvatarProps = Omit<ComponentProps<typeof AvatarPrimitive>, "className"> &
  VariantProps<typeof avatarVariants> & {
    className?: string;
  };

/** The circle. Its size sets the size of the initial inside it too. */
function Avatar({ className, size, ...props }: AvatarProps) {
  return (
    <AvatarPrimitive
      data-size={size ?? "default"}
      className={cn(avatarVariants({ size }), className)}
      {...props}
    />
  );
}

function AvatarImage({
  className,
  ...props
}: Omit<ComponentProps<typeof AvatarImagePrimitive>, "className"> & { className?: string }) {
  return (
    <AvatarImagePrimitive
      className={cn("aspect-square size-full rounded-full object-cover", className)}
      {...props}
    />
  );
}

/** What shows without a picture: an initial on a tint (see `avatarTint.ts`). */
function AvatarFallback({
  className,
  ...props
}: Omit<ComponentProps<typeof AvatarFallbackPrimitive>, "className"> & { className?: string }) {
  return (
    <AvatarFallbackPrimitive
      className={cn("flex size-full items-center justify-center rounded-full bg-muted", className)}
      {...props}
    />
  );
}

/** A small dot on the circle's lower right corner, such as a presence dot. */
function AvatarBadge({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="avatar-badge"
      className={cn(
        "absolute -right-0.5 -bottom-0.5 z-10 size-3 rounded-full ring-2 ring-background",
        className,
      )}
      {...props}
    />
  );
}

/** Avatars in a row, each overlapping the one before, ringed in the surface colour. */
function AvatarGroup({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group"
      className={cn(
        "flex -space-x-2 *:data-[slot=avatar]:ring-2 *:data-[slot=avatar]:ring-background",
        className,
      )}
      {...props}
    />
  );
}

/** A circle at the end of a group, for how many more there are. */
function AvatarGroupCount({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="avatar-group-count"
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs text-muted-foreground ring-2 ring-background",
        className,
      )}
      {...props}
    />
  );
}

export {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  AvatarImage,
  type AvatarSize,
};
